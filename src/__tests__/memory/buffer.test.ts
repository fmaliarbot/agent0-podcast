import { describe, it, expect, beforeEach } from 'vitest';
import { MessageBuffer } from '../../memory/buffer';
import type { SlackMessage } from '../../memory/types';

describe('MessageBuffer', () => {
  let buffer: MessageBuffer;

  beforeEach(() => {
    buffer = new MessageBuffer(['inc-*', 'incident-*', 'outage-*']);
  });

  describe('isIncidentChannel', () => {
    it('matches incident patterns', () => {
      expect(buffer.isIncidentChannel('inc-redis-down')).toBe(true);
      expect(buffer.isIncidentChannel('incident-checkout')).toBe(true);
      expect(buffer.isIncidentChannel('outage-db')).toBe(true);
    });

    it('rejects non-incident channels', () => {
      expect(buffer.isIncidentChannel('general')).toBe(false);
      expect(buffer.isIncidentChannel('engineering')).toBe(false);
      expect(buffer.isIncidentChannel('liveoperations')).toBe(false);
    });
  });

  describe('addMessage - incident channels', () => {
    it('buffers all messages for incident channels', () => {
      const msg1: SlackMessage = { ts: '1700000000.000001', user: 'U001', text: 'Redis down!' };
      const msg2: SlackMessage = { ts: '1700000001.000001', user: 'U002', text: 'Looking into it' };

      buffer.addMessage('C123', 'inc-redis-down', msg1);
      buffer.addMessage('C123', 'inc-redis-down', msg2);

      const incidents = buffer.getIncidentChannels();
      expect(incidents).toHaveLength(1);
      expect(incidents[0].messages).toHaveLength(2);
      expect(incidents[0].channelName).toBe('inc-redis-down');
    });

    it('ignores thread_ts for incident channels', () => {
      const msg: SlackMessage = { ts: '1700000000.000001', user: 'U001', text: 'Reply', thread_ts: '1699999999.000000' };
      buffer.addMessage('C123', 'inc-redis-down', msg);

      const incidents = buffer.getIncidentChannels();
      expect(incidents[0].messages).toHaveLength(1);
      expect(incidents[0].threads.size).toBe(0); // No thread separation for incidents
    });
  });

  describe('addMessage - non-incident channels', () => {
    it('separates messages by thread', () => {
      const thread1Msg1: SlackMessage = { ts: '1700000000.000001', user: 'U001', text: 'Thread 1 start', thread_ts: '1700000000.000001' };
      const thread1Msg2: SlackMessage = { ts: '1700000001.000001', user: 'U002', text: 'Thread 1 reply', thread_ts: '1700000000.000001' };
      const thread2Msg1: SlackMessage = { ts: '1700000002.000001', user: 'U001', text: 'Thread 2 start', thread_ts: '1700000002.000001' };

      buffer.addMessage('C456', 'liveoperations', thread1Msg1);
      buffer.addMessage('C456', 'liveoperations', thread1Msg2);
      buffer.addMessage('C456', 'liveoperations', thread2Msg1);

      const threads = buffer.getNonIncidentThreads();
      expect(threads).toHaveLength(2);
      expect(threads.find((t) => t.threadTs === '1700000000.000001')?.messages).toHaveLength(2);
      expect(threads.find((t) => t.threadTs === '1700000002.000001')?.messages).toHaveLength(1);
    });

    it('collects non-threaded messages separately', () => {
      const threadedMsg: SlackMessage = { ts: '1700000000.000001', user: 'U001', text: 'In thread', thread_ts: '1700000000.000001' };
      const nonThreadedMsg: SlackMessage = { ts: '1700000001.000001', user: 'U002', text: 'Not in thread' };

      buffer.addMessage('C456', 'liveoperations', threadedMsg);
      buffer.addMessage('C456', 'liveoperations', nonThreadedMsg);

      const threads = buffer.getNonIncidentThreads();
      expect(threads).toHaveLength(1);

      // Non-threaded messages become conversations
      const convos = buffer.getNonThreadedConversations(30, 1); // minMessages=1 for testing
      expect(convos).toHaveLength(1);
      expect(convos[0].messages).toHaveLength(1);
    });
  });

  describe('getNonThreadedConversations', () => {
    it('clusters messages by time gaps', () => {
      // First conversation at 10:00
      const msg1: SlackMessage = { ts: '1700000000.000000', user: 'U001', text: 'Hello' }; // 10:00:00
      const msg2: SlackMessage = { ts: '1700000060.000000', user: 'U002', text: 'Hi there' }; // 10:01:00

      // Second conversation at 11:00 (60 min gap)
      const msg3: SlackMessage = { ts: '1700003600.000000', user: 'U001', text: 'New topic' }; // 11:00:00
      const msg4: SlackMessage = { ts: '1700003660.000000', user: 'U003', text: 'Interesting' }; // 11:01:00

      buffer.addMessage('C456', 'general', msg1);
      buffer.addMessage('C456', 'general', msg2);
      buffer.addMessage('C456', 'general', msg3);
      buffer.addMessage('C456', 'general', msg4);

      const convos = buffer.getNonThreadedConversations(30, 2); // 30 min gap, min 2 messages
      expect(convos).toHaveLength(2);
      expect(convos[0].messages).toHaveLength(2);
      expect(convos[1].messages).toHaveLength(2);
    });

    it('filters out conversations below minimum messages', () => {
      const msg1: SlackMessage = { ts: '1700000000.000000', user: 'U001', text: 'Single message' };

      buffer.addMessage('C456', 'general', msg1);

      const convos = buffer.getNonThreadedConversations(30, 2); // min 2 messages
      expect(convos).toHaveLength(0);
    });

    it('considers participant continuity', () => {
      // Same participants, short gaps - should be one conversation
      const msg1: SlackMessage = { ts: '1700000000.000000', user: 'U001', text: 'Hey Alice' };
      const msg2: SlackMessage = { ts: '1700000120.000000', user: 'U002', text: 'Hey Bob' }; // 2 min
      const msg3: SlackMessage = { ts: '1700000240.000000', user: 'U001', text: 'Question?' }; // 2 min

      buffer.addMessage('C456', 'general', msg1);
      buffer.addMessage('C456', 'general', msg2);
      buffer.addMessage('C456', 'general', msg3);

      const convos = buffer.getNonThreadedConversations(30, 2);
      expect(convos).toHaveLength(1);
      expect(convos[0].messages).toHaveLength(3);
      expect(convos[0].participants.size).toBe(2);
    });
  });

  describe('associateMessagesWithThreads', () => {
    it('associates nearby non-threaded messages with threads', () => {
      // Thread starts at 10:00
      const threadStart: SlackMessage = { ts: '1700000000.000000', user: 'U001', text: 'Thread topic', thread_ts: '1700000000.000000' };

      // Non-threaded reply 5 minutes later from same user
      const relatedMsg: SlackMessage = { ts: '1700000300.000000', user: 'U001', text: 'Related comment' };

      // Unrelated message 30 minutes later from different user
      const unrelatedMsg: SlackMessage = { ts: '1700001800.000000', user: 'U003', text: 'Different topic' };

      buffer.addMessage('C456', 'liveoperations', threadStart);
      buffer.addMessage('C456', 'liveoperations', relatedMsg);
      buffer.addMessage('C456', 'liveoperations', unrelatedMsg);

      const associations = buffer.associateMessagesWithThreads(15); // 15 min window

      // The related message should be associated with the thread
      expect(associations.size).toBe(1);
      const key = 'C456-1700000000.000000';
      expect(associations.get(key)).toHaveLength(1);
      expect(associations.get(key)?.[0].text).toBe('Related comment');

      // Unrelated message should remain in non-threaded
      const convos = buffer.getNonThreadedConversations(30, 1);
      expect(convos).toHaveLength(1);
      expect(convos[0].messages[0].text).toBe('Different topic');
    });
  });

  describe('clear methods', () => {
    it('clears a specific channel', () => {
      buffer.addMessage('C123', 'inc-redis', { ts: '1', user: 'U1', text: 'msg' });
      buffer.addMessage('C456', 'inc-db', { ts: '2', user: 'U1', text: 'msg' });

      buffer.clearChannel('C123');

      const incidents = buffer.getIncidentChannels();
      expect(incidents).toHaveLength(1);
      expect(incidents[0].channelId).toBe('C456');
    });

    it('clears all buffers', () => {
      buffer.addMessage('C123', 'inc-redis', { ts: '1', user: 'U1', text: 'msg' });
      buffer.addMessage('C456', 'general', { ts: '2', user: 'U1', text: 'msg' });

      buffer.clearAll();

      expect(buffer.getIncidentChannels()).toHaveLength(0);
      expect(buffer.getNonIncidentThreads()).toHaveLength(0);
    });
  });

  describe('getStats', () => {
    it('returns correct statistics', () => {
      // Add incident messages
      buffer.addMessage('C123', 'inc-redis', { ts: '1', user: 'U1', text: 'msg1' });
      buffer.addMessage('C123', 'inc-redis', { ts: '2', user: 'U1', text: 'msg2' });

      // Add thread messages
      buffer.addMessage('C456', 'general', { ts: '3', user: 'U1', text: 'msg3', thread_ts: '3' });
      buffer.addMessage('C456', 'general', { ts: '4', user: 'U1', text: 'msg4', thread_ts: '3' });

      // Add non-threaded
      buffer.addMessage('C456', 'general', { ts: '5', user: 'U1', text: 'msg5' });

      const stats = buffer.getStats();
      expect(stats.channelCount).toBe(2);
      expect(stats.incidentChannels).toBe(1);
      expect(stats.threadCount).toBe(1);
      expect(stats.totalMessages).toBe(5);
    });
  });

  describe('setIncidentPatterns', () => {
    it('updates patterns dynamically', () => {
      expect(buffer.isIncidentChannel('sev1-critical')).toBe(false);

      buffer.setIncidentPatterns(['sev1-*', 'sev2-*']);

      expect(buffer.isIncidentChannel('sev1-critical')).toBe(true);
      expect(buffer.isIncidentChannel('inc-redis')).toBe(false); // Old pattern no longer matches
    });
  });
});
