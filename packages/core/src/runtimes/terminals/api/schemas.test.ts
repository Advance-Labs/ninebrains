import { describe, expect, it } from 'vitest';
import { LOCAL_HOST_REF } from '#primitives/host/api';
import { terminalsContract } from './contract';
import {
  startTerminalInputSchema,
  startTerminalSpecSchema,
  terminalSessionStateSchema,
} from './schemas';

describe('startTerminalSpecSchema shell intent', () => {
  it('accepts a spec carrying only shell intent', () => {
    const parsed = startTerminalSpecSchema.parse({
      cwd: '/repo',
      env: {},
      shellIntent: 'zsh',
    });

    expect(parsed.shellIntent).toBe('zsh');
  });

  it('treats a missing shell intent as target-default', () => {
    const parsed = startTerminalSpecSchema.parse({ cwd: '/repo', env: {} });

    expect(parsed.shellIntent).toBeUndefined();
  });

  it('rejects an unknown shell intent', () => {
    const result = startTerminalSpecSchema.safeParse({
      cwd: '/repo',
      env: {},
      shellIntent: 'nushell',
    });

    expect(result.success).toBe(false);
  });

  it('exposes a host-agnostic getShellAvailability procedure', () => {
    expect(terminalsContract.getShellAvailability).toBeDefined();
    expect(terminalsContract.getShellAvailability.input.safeParse(undefined).success).toBe(true);
  });
});

describe('shared session control', () => {
  const key = {
    workspace: {
      host: LOCAL_HOST_REF,
      path: { root: { kind: 'posix' as const }, segments: ['repo'] },
    },
    id: 'project:task:terminal',
  };
  const viewer = { viewerId: 'desktop-1', label: 'Windows PC' };

  it('parses start and resize from a client that predates viewers', () => {
    const start = { key, spec: { cwd: '/repo', env: {} } };
    expect(startTerminalInputSchema.parse(start)).not.toHaveProperty('viewer');
    const resize = { key, cols: 80, rows: 24 };
    expect(terminalsContract.resize.input.parse(resize)).toEqual(resize);
  });

  it('round-trips the viewer on start, resize and takeControl', () => {
    const start = { key, spec: { cwd: '/repo', env: {} }, viewer };
    expect(startTerminalInputSchema.parse(start).viewer).toEqual(viewer);
    const input = { key, viewer, cols: 80, rows: 24 };
    expect(terminalsContract.resize.input.parse(input)).toEqual(input);
    expect(terminalsContract.takeControl.input.parse(input)).toEqual(input);
    expect(terminalsContract.takeControl.input.safeParse({ ...input, rows: 0 }).success).toBe(
      false
    );
  });

  it('tells an absent controller from nobody in control', () => {
    const controller = terminalSessionStateSchema.shape.controller;
    expect(controller.parse(undefined)).toBeUndefined();
    expect(controller.parse(null)).toBeNull();
    expect(controller.parse({ ...viewer, since: 5 })).toEqual({ ...viewer, since: 5 });
  });
});
