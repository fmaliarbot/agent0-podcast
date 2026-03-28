import { describe, it, expect } from 'vitest';
import { MemoryClassifier } from '../../memory-service/classifier';

describe('MemoryClassifier', () => {
  describe('fallback classification (Ollama disabled)', () => {
    const classifier = new MemoryClassifier({ enabled: false });

    it('classifies directive-like text as directive', async () => {
      const result = await classifier.classify(
        'always check Datadog APM before querying the database'
      );
      expect(result.type).toBe('directive');
      expect(result.section).toBe('Workflow');
    });

    it('classifies fact-like text as fact', async () => {
      const result = await classifier.classify(
        'the outage on March 5 was caused by missing pool.release() and it was fixed in PR #4521'
      );
      expect(result.type).toBe('fact');
    });

    it('classifies people/contact info as directive with People section', async () => {
      const result = await classifier.classify(
        '@sarah owns the Shopify sync in product-sync-service'
      );
      expect(result.type).toBe('directive');
      expect(result.section).toBe('People & Contacts');
    });

    it('classifies architecture choices as directive with Architecture section', async () => {
      const result = await classifier.classify(
        'team-marketplace uses Go (back-office-go), not Elixir'
      );
      expect(result.type).toBe('directive');
      expect(result.section).toBe('Architecture');
    });

    it('classifies deployment facts as fact', async () => {
      const result = await classifier.classify(
        'live-api v2.48.1 deployed on March 17 with rate limiting'
      );
      expect(result.type).toBe('fact');
    });

    it('classifies incident findings as fact', async () => {
      const result = await classifier.classify(
        'the outage on Feb 14 was caused by ALB misconfiguration'
      );
      expect(result.type).toBe('fact');
    });

    it('classifies workflow preferences as directive', async () => {
      const result = await classifier.classify(
        'prefer checking Redis before PostgreSQL for latency issues'
      );
      expect(result.type).toBe('directive');
    });

    it('defaults to directive for ambiguous input', async () => {
      const result = await classifier.classify('some generic statement about the codebase');
      expect(result.type).toBe('directive');
      expect(result.confidence).toBeLessThan(0.6);
    });

    it('always returns a confidence score', async () => {
      const result = await classifier.classify('anything');
      expect(typeof result.confidence).toBe('number');
      expect(result.confidence).toBeGreaterThanOrEqual(0);
      expect(result.confidence).toBeLessThanOrEqual(1);
    });

    it('classifies role/ownership claim as directive (People & Contacts)', async () => {
      const result = await classifier.classify("I'm the lead for Instant Rips");
      expect(result.type).toBe('directive');
      expect(result.section).toBe('People & Contacts');
    });

    it('classifies "I am the tech lead" as directive (People & Contacts)', async () => {
      const result = await classifier.classify('I am the technical lead for instant rips');
      expect(result.type).toBe('directive');
      expect(result.section).toBe('People & Contacts');
    });

    it('classifies "my role is X on team Y" as directive (People & Contacts)', async () => {
      const result = await classifier.classify('my role is backend engineer on the marketplace team');
      expect(result.type).toBe('directive');
      expect(result.section).toBe('People & Contacts');
    });

    it('classifies personal style preference as user_preference', async () => {
      const result = await classifier.classify('I prefer verbose investigation output');
      expect(result.type).toBe('user_preference');
    });

    it('classifies "I like" as user_preference', async () => {
      const result = await classifier.classify('I like to see SQL queries in my investigations');
      expect(result.type).toBe('user_preference');
    });

    it('classifies "for me" style request as user_preference', async () => {
      const result = await classifier.classify('for me always show raw Datadog queries');
      expect(result.type).toBe('user_preference');
    });

    it('keeps global conventions as directive (not user_preference)', async () => {
      const result = await classifier.classify('we prefer tabs over spaces in live-api');
      expect(result.type).toBe('directive');
    });

    it('sets needsClarification when directive and user_preference signals overlap', async () => {
      const result = classifier.fallbackClassify('I always check Datadog before querying the database');
      expect(result.needsClarification).toBeDefined();
    });
  });
});
