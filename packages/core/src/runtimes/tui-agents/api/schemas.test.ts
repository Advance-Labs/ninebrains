import { describe, expect, it } from 'vitest';
import { tuiAgentsContract } from './contract';
import {
  persistedTuiAgentStartInputSchema,
  tuiAgentStartInputSchema,
  tuiSessionStateSchema,
} from './schemas';

const viewer = { viewerId: 'desktop-1', label: 'MacBook Pro' };
const start = {
  conversationId: 'c1',
  providerId: 'claude',
  cwd: '/repo',
  sessionId: null,
  model: null,
  cols: 80,
  rows: 24,
};

describe('shared session control', () => {
  it('parses start and resize from a client that predates viewers', () => {
    expect(tuiAgentStartInputSchema.parse(start)).toEqual(start);
    const resize = { conversationId: 'c1', cols: 80, rows: 24 };
    expect(tuiAgentsContract.resize.input.parse(resize)).toEqual(resize);
  });

  it('round-trips the viewer, but never into a persisted intent', () => {
    expect(tuiAgentStartInputSchema.parse({ ...start, viewer })).toEqual({ ...start, viewer });
    expect(persistedTuiAgentStartInputSchema.parse({ ...start, viewer })).toEqual(start);
  });

  it('rejects takeControl without a viewer or with an empty size', () => {
    const input = { conversationId: 'c1', viewer, cols: 80, rows: 24 };
    const schema = tuiAgentsContract.takeControl.input;
    expect(schema.parse(input)).toEqual(input);
    expect(schema.safeParse({ ...input, viewer: undefined }).success).toBe(false);
    expect(schema.safeParse({ ...input, cols: 0 }).success).toBe(false);
  });

  it('tells an absent controller from nobody in control', () => {
    const controller = tuiSessionStateSchema.shape.controller;
    expect(controller.parse(undefined)).toBeUndefined();
    expect(controller.parse(null)).toBeNull();
    expect(controller.parse({ ...viewer, since: 5 })).toEqual({ ...viewer, since: 5 });
  });

  it('accepts images only', () => {
    expect(tuiAgentsContract.uploadImage.accept).toContain('image/png');
    expect(tuiAgentsContract.uploadImage.accept).not.toContain('image/svg+xml');
  });
});
