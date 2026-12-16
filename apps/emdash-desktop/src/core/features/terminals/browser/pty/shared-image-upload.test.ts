import { beforeEach, describe, expect, it, vi } from 'vitest';
import { uploadSharedImages } from './shared-image-upload';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('@emdash/ui/react/primitives', () => ({ toast: { error: toastError } }));

const png = () => new File(['bytes'], 'C:\\private\\shot.png', { type: 'image/png' });

describe('uploadSharedImages', () => {
  beforeEach(() => toastError.mockReset());

  it('returns the host paths in order and does not send local file names', async () => {
    const uploadImage = vi
      .fn()
      .mockResolvedValueOnce({ success: true, data: { path: '/up/1.png' } })
      .mockResolvedValueOnce({ success: true, data: { path: '/up/2.png' } });
    expect(await uploadSharedImages({ uploadImage }, [png(), png()])).toEqual([
      '/up/1.png',
      '/up/2.png',
    ]);
    expect(uploadImage.mock.calls[0]?.[0]).toMatchObject({
      name: 'image',
      mimeType: 'image/png',
      size: 5,
    });
    expect(toastError).not.toHaveBeenCalled();
  });

  it('returns nothing and shows the error when any upload fails', async () => {
    const uploadImage = vi
      .fn()
      .mockResolvedValueOnce({ success: true, data: { path: '/up/1.png' } })
      .mockResolvedValueOnce({ success: false, error: { type: 'io', message: 'Disk is full' } });
    expect(await uploadSharedImages({ uploadImage }, [png(), png()])).toBeNull();
    expect(toastError).toHaveBeenCalledExactlyOnceWith('Could not add the image', {
      description: 'Disk is full',
    });
  });

  it('reports a lost connection', async () => {
    const uploadImage = vi.fn().mockRejectedValue(new Error('Connection lost'));
    expect(await uploadSharedImages({ uploadImage }, [png()])).toBeNull();
    expect(toastError).toHaveBeenCalledOnce();
  });

  it('rejects images it cannot send before uploading', async () => {
    const uploadImage = vi.fn();
    const large = png();
    Object.defineProperty(large, 'size', { value: 26 * 1024 * 1024 });
    expect(await uploadSharedImages({ uploadImage }, [large])).toBeNull();
    const heic = new File(['x'], 'a.heic', { type: 'image/heic' });
    expect(await uploadSharedImages({ uploadImage }, [heic])).toBeNull();
    expect(uploadImage).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(2);
  });
});
