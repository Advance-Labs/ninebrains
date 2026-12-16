import { describe, expect, it } from 'vitest';
import {
  claimControl,
  decideResize,
  sessionControllerSchema,
  sessionImageUploadErrorSchema,
  sessionViewerSchema,
} from '.';

const viewerA = { viewerId: 'a', label: 'Windows PC' };
const viewerB = { viewerId: 'b', label: 'MacBook Pro' };
const controllerA = { ...viewerA, since: 10 };

describe('decideResize', () => {
  it('gives control to the first viewer', () => {
    expect(decideResize(null, viewerA, 10)).toEqual({ controller: controllerA });
  });

  it('applies an old client without taking control when nobody holds it', () => {
    expect(decideResize(null, undefined, 10)).toEqual({ controller: null });
  });

  it('applies a resize from the controller and keeps its record', () => {
    expect(decideResize(controllerA, viewerA, 99)?.controller).toBe(controllerA);
  });

  it('ignores another viewer', () => {
    expect(decideResize(controllerA, viewerB, 99)).toBeNull();
  });

  it('ignores a client without a viewer id while somebody holds control', () => {
    expect(decideResize(controllerA, undefined, 99)).toBeNull();
  });
});

describe('claimControl', () => {
  it('moves control to another viewer and restarts the clock', () => {
    expect(claimControl(controllerA, viewerB, 99)).toEqual({ ...viewerB, since: 99 });
  });

  it('keeps the record when the viewer already holds control', () => {
    expect(claimControl(controllerA, viewerA, 99)).toBe(controllerA);
  });
});

describe('schemas', () => {
  it('round-trips a viewer, a controller and each upload error', () => {
    expect(sessionViewerSchema.parse(viewerA)).toEqual(viewerA);
    expect(sessionControllerSchema.parse(controllerA)).toEqual(controllerA);
    for (const type of ['not-found', 'upload-unavailable', 'upload-rejected', 'io'] as const) {
      const error = { type, message: 'x' };
      expect(sessionImageUploadErrorSchema.parse(error)).toEqual(error);
    }
  });

  it('rejects an empty id and an over-long label', () => {
    expect(sessionViewerSchema.safeParse({ viewerId: '', label: 'x' }).success).toBe(false);
    expect(sessionViewerSchema.safeParse({ viewerId: 'a', label: 'x'.repeat(65) }).success).toBe(
      false
    );
  });
});
