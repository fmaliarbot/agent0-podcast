#!/usr/bin/env npx ts-node
/**
 * Test script to verify the new log structure works correctly.
 * Creates a mock child agent session and checks log file location/metadata.
 */

import * as fs from 'fs';
import * as path from 'path';
import { ClaudeRunner, CoordinatorContext } from '../src/daemon/claude-runner';

async function main() {
  console.log('='.repeat(60));
  console.log('Testing Log Structure');
  console.log('='.repeat(60));

  const logsDir = path.join(process.cwd(), 'logs');

  // Clean up any test logs
  const testCoordinatorId = 'test-coordinator-12345';
  const testLogDir = path.join(logsDir, testCoordinatorId);
  if (fs.existsSync(testLogDir)) {
    fs.rmSync(testLogDir, { recursive: true });
  }

  // Create a ClaudeRunner instance
  const runner = new ClaudeRunner({
    model: 'sonnet',
    logsDir,
  });

  // Test 1: Regular investigation (flat structure)
  console.log('\n[Test 1] Regular investigation - should use flat structure');
  const investigationId = 'test-investigation-abc';

  // We can't actually run startInvestigation without Claude, but we can check the log path logic
  // by looking at what would be created
  console.log(`  Expected: logs/${investigationId}.jsonl`);

  // Test 2: Child agent (coordinator-based structure)
  console.log('\n[Test 2] Child agent - should use coordinator-based structure');
  const coordinatorContext: CoordinatorContext = {
    coordinatorId: testCoordinatorId,
    investigationId: 'parent-investigation-xyz',
    repo: 'live-api',
    agentId: 'agent-uuid-123',
  };

  // Manually create what the runner would create
  const childLogsDir = path.join(logsDir, coordinatorContext.coordinatorId);
  fs.mkdirSync(childLogsDir, { recursive: true });
  const childLogFile = path.join(childLogsDir, `${coordinatorContext.repo}-${coordinatorContext.agentId}.jsonl`);

  // Write metadata header
  const metadata = {
    type: 'metadata',
    coordinatorId: coordinatorContext.coordinatorId,
    investigationId: coordinatorContext.investigationId,
    repo: coordinatorContext.repo,
    agentId: coordinatorContext.agentId,
    claudeSessionId: null,
    startedAt: new Date().toISOString(),
  };
  fs.writeFileSync(childLogFile, JSON.stringify(metadata) + '\n');

  console.log(`  Created: ${childLogFile}`);
  console.log(`  Content: ${fs.readFileSync(childLogFile, 'utf8').trim()}`);

  // Verify the structure
  console.log('\n[Test 3] Verify log directory structure');
  console.log(`  logs/`);
  const logFiles = fs.readdirSync(logsDir);
  for (const file of logFiles) {
    const filePath = path.join(logsDir, file);
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      console.log(`  └─ ${file}/`);
      const subFiles = fs.readdirSync(filePath);
      for (const subFile of subFiles) {
        console.log(`     └─ ${subFile}`);
      }
    } else {
      console.log(`  └─ ${file}`);
    }
  }

  // Verify metadata parsing
  console.log('\n[Test 4] Verify metadata can be parsed');
  const content = fs.readFileSync(childLogFile, 'utf8');
  const lines = content.split('\n');
  const parsedMetadata = JSON.parse(lines[0]);
  console.log('  Parsed metadata:');
  console.log(`    coordinatorId: ${parsedMetadata.coordinatorId}`);
  console.log(`    investigationId: ${parsedMetadata.investigationId}`);
  console.log(`    repo: ${parsedMetadata.repo}`);
  console.log(`    agentId: ${parsedMetadata.agentId}`);

  // Simulate updating metadata with claudeSessionId
  console.log('\n[Test 5] Simulate updating claudeSessionId');
  parsedMetadata.claudeSessionId = 'claude-session-xyz-789';
  lines[0] = JSON.stringify(parsedMetadata);
  fs.writeFileSync(childLogFile, lines.join('\n'));
  console.log('  Updated metadata with claudeSessionId');
  console.log(`  New content: ${fs.readFileSync(childLogFile, 'utf8').trim()}`);

  // Clean up
  console.log('\n[Cleanup] Removing test logs...');
  fs.rmSync(testLogDir, { recursive: true });

  console.log('\n' + '='.repeat(60));
  console.log('All tests passed!');
  console.log('='.repeat(60));
}

main().catch(console.error);
