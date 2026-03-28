/**
 * Datadog Error Fetcher
 *
 * Fetches errors from Datadog Error Tracking and APM Traces APIs.
 * Validates responses with zod, falls back to Events API if validation fails.
 * Supports .agent0-ignore for skipping known errors.
 */

import { z } from 'zod';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { ActionConfig, DatadogError } from './types';
import { log } from './logger';

// ---------------------------------------------------------------------------
// Zod Schemas for API Response Validation
// ---------------------------------------------------------------------------

// Search result items (lightweight — just id + total_count)
const ErrorTrackingSearchItemSchema = z.object({
  id: z.string(),
  type: z.string().optional(),
  attributes: z.object({
    total_count: z.number().optional(),
  }).passthrough(),
}).passthrough();

// Full issue objects (returned in the "included" array when ?include=issue)
const ErrorTrackingIssueSchema = z.object({
  id: z.string(),
  type: z.string().optional(),
  attributes: z.object({
    error_message: z.string().optional(),
    error_type: z.string().optional(),
    file_path: z.string().optional(),
    function_name: z.string().optional(),
    first_seen: z.number().optional(), // Unix millis
    last_seen: z.number().optional(),  // Unix millis
    first_seen_version: z.string().optional(),
    last_seen_version: z.string().optional(),
    is_crash: z.boolean().optional(),
    languages: z.array(z.string()).optional(),
    platform: z.string().optional(),
    service: z.string().optional(),
    state: z.string().optional(), // OPEN, IGNORED, RESOLVED, etc.
  }).passthrough(),
}).passthrough();

const ErrorTrackingResponseSchema = z.object({
  data: z.array(ErrorTrackingSearchItemSchema),
  included: z.array(ErrorTrackingIssueSchema).optional(),
}).passthrough();

export { ErrorTrackingResponseSchema, ErrorTrackingIssueSchema };

const APMSpanSchema = z.object({
  attributes: z.object({
    service: z.string().optional(),
    resource: z.string().optional(),
    type: z.string().optional(),
    meta: z.record(z.string()).optional(),
    trace_id: z.string().optional(),
    span_id: z.string().optional(),
    start: z.number().optional(),
    duration: z.number().optional(),
  }).passthrough(),
}).passthrough();

const APMSearchResponseSchema = z.object({
  data: z.array(APMSpanSchema),
}).passthrough();

export { APMSearchResponseSchema };

// Events API fallback schema
const EventsResponseSchema = z.object({
  data: z.array(z.object({
    attributes: z.object({
      attributes: z.record(z.unknown()).optional(),
      message: z.string().optional(),
      service: z.string().optional(),
      tags: z.array(z.string()).optional(),
      timestamp: z.string().optional(),
    }).passthrough(),
  }).passthrough()),
}).passthrough();

export { EventsResponseSchema };

// ---------------------------------------------------------------------------
// Datadog API Client
// ---------------------------------------------------------------------------

async function datadogRequest(
  method: string,
  path: string,
  config: ActionConfig,
  body?: unknown,
): Promise<unknown> {
  const site = config.datadogSite || 'datadoghq.com';
  const baseUrl = `https://api.${site}`;
  const url = `${baseUrl}${path}`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'DD-API-KEY': config.datadogApiKey,
    'DD-APPLICATION-KEY': config.datadogAppKey,
  };

  const response = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!response.ok) {
    const text = await response.text().catch(() => 'unknown');
    throw new Error(`Datadog API ${method} ${path} returned ${response.status}: ${text}`);
  }

  return response.json();
}

// ---------------------------------------------------------------------------
// Error Tracking API
// ---------------------------------------------------------------------------

async function fetchFromErrorTracking(config: ActionConfig): Promise<DatadogError[]> {
  const now = Date.now();
  const windowMs = config.timeWindowHours * 60 * 60 * 1000;
  const fromMs = now - windowMs;

  const query = config.datadogService ? `service:${config.datadogService}` : '*';

  const body = {
    data: {
      attributes: {
        from: fromMs,
        to: now,
        query,
        order_by: 'TOTAL_COUNT',
        persona: 'ALL',
      },
      type: 'search_request',
    },
  };

  log.setComponent('datadog');
  log.info(`POST /api/v2/error-tracking/issues/search?include=issue`);
  log.meta(`Query: "${query}", Window: ${new Date(fromMs).toISOString()} → ${new Date(now).toISOString()}`);

  // The ?include=issue parameter tells the API to return full issue details
  // in the "included" array, avoiding N+1 GET calls per issue.
  const raw = await datadogRequest(
    'POST',
    '/api/v2/error-tracking/issues/search?include=issue',
    config,
    body,
  );

  const parsed = ErrorTrackingResponseSchema.safeParse(raw);
  if (!parsed.success) {
    log.warn('Error Tracking response validation failed');
    log.errorDetail('Validation errors:', parsed.error.format());
    log.errorDetail('Raw response sample:', JSON.stringify(raw).slice(0, 2000));
    return [];
  }

  const searchResults = parsed.data.data;
  const includedIssues = parsed.data.included || [];
  log.success(`Search returned ${searchResults.length} results, ${includedIssues.length} included issues`);

  if (includedIssues.length === 0 && searchResults.length > 0) {
    log.warn('Got search results but no included issues — this is unexpected');
    log.errorDetail('Raw response keys:', Object.keys(raw as Record<string, unknown>).join(', '));
  }

  // Build a map of total_count from search results (for ranking)
  const countMap = new Map<string, number>();
  for (const item of searchResults) {
    countMap.set(item.id, item.attributes.total_count || 0);
  }

  // Process the included full issue objects
  const site = config.datadogSite || 'datadoghq.com';
  return includedIssues
    .filter((issue) => {
      const state = issue.attributes.state;
      // Filter out ignored and resolved issues
      return state !== 'IGNORED' && state !== 'RESOLVED';
    })
    .slice(0, 50) // Fetch a generous batch — deduplication happens downstream
    .map((issue): DatadogError => {
      const attrs = issue.attributes;
      const count = countMap.get(issue.id) || 0;
      // Build a descriptive title from error_type and error_message
      // error_type alone is often too generic (e.g. "error" in Elixir)
      const errorType = attrs.error_type || '';
      const errorMsg = attrs.error_message || '';
      let title = 'Unknown Error';
      if (errorType && errorMsg) {
        // Truncate message to keep title readable
        const shortMsg = errorMsg.length > 120 ? errorMsg.slice(0, 120) + '...' : errorMsg;
        title = `${errorType}: ${shortMsg}`;
      } else if (errorMsg) {
        title = errorMsg.length > 150 ? errorMsg.slice(0, 150) + '...' : errorMsg;
      } else if (errorType) {
        title = errorType;
      }

      return {
        id: issue.id,
        source: 'error_tracking',
        title,
        message: attrs.error_message || '',
        stackTrace: attrs.error_message, // Error Tracking embeds stack in the message
        service: attrs.service || config.datadogService,
        resource: attrs.file_path || attrs.function_name,
        count,
        firstSeen: attrs.first_seen ? new Date(attrs.first_seen).toISOString() : new Date().toISOString(),
        lastSeen: attrs.last_seen ? new Date(attrs.last_seen).toISOString() : new Date().toISOString(),
        tags: attrs.languages || [],
        fingerprint: issue.id, // The issue ID is the fingerprint
        errorTrackingUrl: `https://app.${site}/error-tracking/issue/${issue.id}`,
        // Extended fields for PR context dump
        errorType: attrs.error_type,
        rawMessage: attrs.error_message,
        filePath: attrs.file_path,
        functionName: attrs.function_name,
        isCrash: attrs.is_crash,
        platform: attrs.platform,
        firstSeenVersion: attrs.first_seen_version,
        lastSeenVersion: attrs.last_seen_version,
      };
    });
}

// ---------------------------------------------------------------------------
// APM Error Traces API
// ---------------------------------------------------------------------------

async function fetchFromAPMTraces(config: ActionConfig): Promise<DatadogError[]> {
  const now = Date.now();
  const windowMs = config.timeWindowHours * 60 * 60 * 1000;

  const body = {
    filter: {
      query: `service:${config.datadogService} @_top_level:1 @status:error`,
      from: new Date(now - windowMs).toISOString(),
      to: new Date(now).toISOString(),
    },
    sort: '-timestamp',
    page: {
      limit: config.maxErrors * 3,
    },
  };

  const raw = await datadogRequest('POST', '/api/v2/spans/events/search', config, body);

  const parsed = APMSearchResponseSchema.safeParse(raw);
  if (!parsed.success) {
    console.warn('APM Traces API response validation failed:', parsed.error.format());
    if (config.debug) {
      console.warn('Raw APM response sample:', JSON.stringify(raw).slice(0, 2000));
    }
    return [];
  }

  // Group spans by error type to deduplicate
  const errorGroups = new Map<string, { spans: z.infer<typeof APMSpanSchema>[]; count: number }>();

  for (const span of parsed.data.data) {
    const meta = span.attributes.meta || {};
    const errorType = meta['error.type'] || meta['error.message'] || 'unknown';
    const group = errorGroups.get(errorType) || { spans: [], count: 0 };
    group.spans.push(span);
    group.count++;
    errorGroups.set(errorType, group);
  }

  return Array.from(errorGroups.entries()).map(([errorType, group]): DatadogError => {
    const representative = group.spans[0];
    const meta = representative.attributes.meta || {};
    const traceId = representative.attributes.trace_id || meta['trace_id'];
    const spanId = representative.attributes.span_id || meta['span_id'];

    return {
      id: `apm-${errorType}-${traceId || Date.now()}`,
      source: 'apm_trace',
      title: errorType,
      message: meta['error.message'] || errorType,
      stackTrace: meta['error.stack'],
      service: representative.attributes.service || config.datadogService,
      resource: representative.attributes.resource,
      count: group.count,
      firstSeen: group.spans[group.spans.length - 1].attributes.start
        ? new Date(group.spans[group.spans.length - 1].attributes.start! / 1_000_000).toISOString()
        : new Date().toISOString(),
      lastSeen: representative.attributes.start
        ? new Date(representative.attributes.start / 1_000_000).toISOString()
        : new Date().toISOString(),
      tags: [],
      traceId,
      spanId,
      fingerprint: `apm-${errorType}`,
      errorTrackingUrl: traceId
        ? `https://app.${config.datadogSite || 'datadoghq.com'}/apm/traces/${traceId}`
        : undefined,
    };
  });
}

// ---------------------------------------------------------------------------
// Events API Fallback
// ---------------------------------------------------------------------------

async function fetchFromEventsAPI(config: ActionConfig): Promise<DatadogError[]> {
  const now = Date.now();
  const windowMs = config.timeWindowHours * 60 * 60 * 1000;

  const body = {
    filter: {
      query: `service:${config.datadogService} status:error`,
      from: new Date(now - windowMs).toISOString(),
      to: new Date(now).toISOString(),
    },
    sort: 'timestamp',
    page: {
      limit: config.maxErrors * 3,
    },
  };

  const raw = await datadogRequest('POST', '/api/v2/events/search', config, body);

  const parsed = EventsResponseSchema.safeParse(raw);
  if (!parsed.success) {
    console.error('Events API fallback also failed validation:', parsed.error.format());
    return [];
  }

  return parsed.data.data.map((event, i): DatadogError => {
    const attrs = event.attributes;
    const message = attrs.message || 'Unknown error';
    return {
      id: `event-${i}-${Date.now()}`,
      source: 'error_tracking',
      title: message.slice(0, 200),
      message,
      service: attrs.service || config.datadogService,
      count: 1,
      firstSeen: attrs.timestamp || new Date().toISOString(),
      lastSeen: attrs.timestamp || new Date().toISOString(),
      tags: attrs.tags || [],
      fingerprint: `event-${Buffer.from(message.slice(0, 100)).toString('base64url').slice(0, 20)}`,
    };
  });
}

// ---------------------------------------------------------------------------
// Ignore List
// ---------------------------------------------------------------------------

export interface IgnoreRule {
  type: 'fingerprint' | 'pattern';
  value: string;
}

export function parseIgnoreFile(content: string): IgnoreRule[] {
  return content
    .split('\n')
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter((line) => line.length > 0)
    .map((line): IgnoreRule | null => {
      if (line.startsWith('fingerprint:')) {
        return { type: 'fingerprint', value: line.slice('fingerprint:'.length).trim() };
      }
      if (line.startsWith('pattern:')) {
        return { type: 'pattern', value: line.slice('pattern:'.length).trim() };
      }
      // Treat bare lines as patterns
      return { type: 'pattern', value: line };
    })
    .filter((rule): rule is IgnoreRule => rule !== null);
}

export function loadIgnoreRules(repoPath: string): IgnoreRule[] {
  const ignorePath = join(repoPath, '.agent0-ignore');
  if (!existsSync(ignorePath)) {
    return [];
  }
  try {
    const content = readFileSync(ignorePath, 'utf-8');
    return parseIgnoreFile(content);
  } catch {
    console.warn(`Failed to read .agent0-ignore at ${ignorePath}`);
    return [];
  }
}

export function matchesIgnoreRules(error: DatadogError, rules: IgnoreRule[]): boolean {
  for (const rule of rules) {
    if (rule.type === 'fingerprint' && error.fingerprint === rule.value) {
      return true;
    }
    if (rule.type === 'pattern') {
      // Convert glob-like pattern to regex
      const regexStr = rule.value
        .replace(/[.+^${}()|[\]\\]/g, '\\$&') // escape regex special chars except *
        .replace(/\*/g, '.*'); // convert * to .*
      try {
        const regex = new RegExp(regexStr, 'i');
        if (regex.test(error.title) || regex.test(error.message)) {
          return true;
        }
      } catch {
        // Invalid regex, skip this rule
        console.warn(`Invalid ignore pattern: ${rule.value}`);
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Main Entry Point
// ---------------------------------------------------------------------------

export async function fetchDatadogErrors(config: ActionConfig): Promise<DatadogError[]> {
  const allErrors: DatadogError[] = [];
  const sourceErrors: Array<{ source: string; error: unknown }> = [];
  let sourcesAttempted = 0;

  for (const source of config.datadogSources) {
    try {
      sourcesAttempted++;
      if (source === 'error_tracking') {
        const errors = await fetchFromErrorTracking(config);
        allErrors.push(...errors);
      } else if (source === 'apm_traces') {
        const errors = await fetchFromAPMTraces(config);
        allErrors.push(...errors);
      } else {
        log.warn(`Unknown Datadog source: ${source}`);
        sourcesAttempted--; // don't count unknown sources
      }
    } catch (err) {
      log.error(`Failed to fetch from ${source}`);
      log.errorDetail('Datadog API error:', err);
      sourceErrors.push({ source, error: err });
    }
  }

  // If ALL attempted sources failed, propagate the error instead of silently returning empty
  if (sourceErrors.length > 0 && sourceErrors.length >= sourcesAttempted) {
    const summary = sourceErrors.map((e) => `${e.source}: ${e.error}`).join('; ');
    throw new Error(`All Datadog sources failed: ${summary}`);
  }

  // Apply ignore rules
  const ignoreRules = loadIgnoreRules(config.repoPath);
  const filtered = allErrors.filter((error) => !matchesIgnoreRules(error, ignoreRules));

  if (allErrors.length !== filtered.length) {
    log.info(
      `Filtered ${allErrors.length - filtered.length} errors via .agent0-ignore (${filtered.length} remaining)`,
    );
  }

  // Sort by impact: count * recency * age penalty
  // maxErrors is enforced AFTER deduplication in the entrypoint, not here —
  // slicing here would discard errors that survive dedup
  const now = Date.now();
  filtered.sort((a, b) => {
    const recencyA = 1 / (1 + (now - new Date(a.lastSeen).getTime()) / 3_600_000);
    const recencyB = 1 / (1 + (now - new Date(b.lastSeen).getTime()) / 3_600_000);
    // Penalize errors that have been known for a long time — they're likely
    // harder to fix and more likely to result in a rejected PR.
    // An error 14 days old gets half the priority score of an identical new one.
    const ageDaysA = (now - new Date(a.firstSeen).getTime()) / 86_400_000;
    const ageDaysB = (now - new Date(b.firstSeen).getTime()) / 86_400_000;
    const agePenaltyA = 1 / (1 + ageDaysA / 14);
    const agePenaltyB = 1 / (1 + ageDaysB / 14);
    return (b.count * recencyB * agePenaltyB) - (a.count * recencyA * agePenaltyA);
  });

  return filtered;
}
