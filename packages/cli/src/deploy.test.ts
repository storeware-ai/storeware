import { describe, expect, it, vi } from 'vitest';
import { ApiError, type ApplyResult } from './api';
import { deployApp, deployLines, submitLines, type DeployApi } from './deploy';

const CREDENTIALS = {
  apiUrl: 'https://api.storeware.ai',
  adminUrl: 'https://admin.storeware.ai',
  token: 'tok',
  organizationId: 'org_1',
};

const PLAIN = `[app]
slug = "size-guide"
name = "Size Guide"

[oauth]
scopes = ["products:read"]
redirect_uris = ["https://example.com/callback"]
`;

const HOSTED = `${PLAIN}
[runtime]
main = "src/index.ts"
`;

const applied = (over: Partial<ApplyResult> = {}): ApplyResult => ({
  pluginId: 'pl_1',
  clientId: 'cl_1',
  created: false,
  scopes: ['products:read'],
  extensions: 0,
  mcpTools: 0,
  removedScopes: [],
  release: { id: 'r_2', version: 2, created: true },
  ...over,
});

function stubs(over: Partial<DeployApi> = {}): DeployApi {
  return {
    applyManifest: vi.fn(async () => applied()),
    uploadBundle: vi.fn(async () => ({ sha256: 'ab'.repeat(32), bytes: 10, stored: true })),
    bundleHostedApp: vi.fn(async () => ({ bytes: new Uint8Array(2048), sha256: 'ab'.repeat(32) })),
    bundlePixel: vi.fn(async () => ({
      bytes: new Uint8Array(512),
      sha256: 'cd'.repeat(32),
      gzipped: 300,
    })),
    uploadEmbed: vi.fn(async () => ({ sha256: 'ef'.repeat(32), bytes: 900, stored: true })),
    bundleEmbed: vi.fn(async () => ({
      bytes: new Uint8Array(900),
      sha256: 'ef'.repeat(32),
      gzipped: 400,
    })),
    ...over,
  };
}

const EMBEDDED = `${PLAIN}
[[extensions.embeds]]
handle = "stars"
name = "Review stars"
source = "src/embed.ts"
pages = ["product"]
connect_hosts = ["api.stars.example.com"]
`;

describe('deploying app embeds', () => {
  it('bundles and uploads each embed to the CDN, and sends the manifest with its hash', async () => {
    const api = stubs();
    const deployed = await deployApp(
      CREDENTIALS,
      { folder: '/app', source: EMBEDDED, publish: false },
      { api },
    );
    expect(api.bundleEmbed).toHaveBeenCalledWith('/app', 'src/embed.ts');
    expect(api.uploadEmbed).toHaveBeenCalledWith(
      CREDENTIALS,
      'size-guide',
      'ef'.repeat(32),
      expect.any(Uint8Array),
    );
    expect(api.uploadBundle).not.toHaveBeenCalled();
    const sent = vi.mocked(api.applyManifest).mock.calls.at(-1)![1];
    expect(sent).toContain(`sha256 = "${'ef'.repeat(32)}"`);
    expect(deployed.embeds).toEqual([{ handle: 'stars', sha256: 'ef'.repeat(32), gzipped: 400 }]);
    expect(deployLines(deployed).join('\n')).toContain('embed          stars efefefefefef');
  });

  it('registers a new app as a draft first, to keep its embed under', async () => {
    let uploads = 0;
    const api = stubs({
      uploadEmbed: vi.fn(async () => {
        uploads += 1;
        if (uploads === 1) throw new ApiError(404, 'not_found', 'No such app.');
        return { sha256: 'ef'.repeat(32), bytes: 900, stored: true };
      }),
      applyManifest: vi
        .fn()
        .mockResolvedValueOnce(applied({ created: true, clientSecret: 'sec_once' }))
        .mockResolvedValueOnce(applied()),
    });
    const deployed = await deployApp(
      CREDENTIALS,
      { folder: '/app', source: EMBEDDED, publish: false },
      { api },
    );
    expect(api.applyManifest).toHaveBeenCalledTimes(2);
    expect(uploads).toBe(2);
    expect(deployed.result.clientSecret).toBe('sec_once');
  });
});

const PIXELED = `${PLAIN}
[[web_pixels]]
handle = "counter"
name = "Visit counter"
source = "src/pixel.ts"
consent = ["analytics"]
events = ["page_viewed"]
`;

describe('deploying web pixels', () => {
  it('bundles and uploads each pixel, and sends the manifest with its hash', async () => {
    const api = stubs();
    const deployed = await deployApp(
      CREDENTIALS,
      { folder: '/app', source: PIXELED, publish: false },
      { api },
    );
    expect(api.bundlePixel).toHaveBeenCalledWith('/app', 'src/pixel.ts');
    expect(api.uploadBundle).toHaveBeenCalledWith(
      CREDENTIALS,
      'size-guide',
      'cd'.repeat(32),
      expect.any(Uint8Array),
    );
    const sent = vi.mocked(api.applyManifest).mock.calls.at(-1)![1];
    expect(sent).toContain(`sha256 = "${'cd'.repeat(32)}"`);
    expect(deployed.pixels).toEqual([{ handle: 'counter', sha256: 'cd'.repeat(32), gzipped: 300 }]);
    expect(deployLines(deployed).join('\n')).toContain('pixel          counter cdcdcdcdcdcd');
  });

  it('registers a new app as a draft first, to keep its pixel under', async () => {
    let uploads = 0;
    const api = stubs({
      uploadBundle: vi.fn(async () => {
        uploads += 1;
        if (uploads === 1) throw new ApiError(404, 'not_found', 'No such app.');
        return { sha256: 'cd'.repeat(32), bytes: 512, stored: true };
      }),
      applyManifest: vi
        .fn()
        .mockResolvedValueOnce(applied({ created: true, clientSecret: 'sec_once' }))
        .mockResolvedValueOnce(applied()),
    });
    const deployed = await deployApp(
      CREDENTIALS,
      { folder: '/app', source: PIXELED, publish: false },
      { api },
    );
    expect(api.applyManifest).toHaveBeenCalledTimes(2);
    expect(deployed.result).toMatchObject({ created: true, clientSecret: 'sec_once' });
  });
});

describe('deployApp', () => {
  it('sends the manifest byte for byte, and nothing to host when it has no runtime', async () => {
    const api = stubs();
    const deployed = await deployApp(
      CREDENTIALS,
      { folder: '/app', source: PLAIN, publish: false },
      { api },
    );
    expect(api.applyManifest).toHaveBeenCalledWith(CREDENTIALS, PLAIN, false);
    expect(api.bundleHostedApp).not.toHaveBeenCalled();
    expect(deployed).toMatchObject({ slug: 'size-guide', publish: false, hosted: null });
  });

  it('registers a new hosted app as a draft first, uploads its code, and keeps the secret', async () => {
    let uploads = 0;
    const api = stubs({
      uploadBundle: vi.fn(async () => {
        uploads += 1;
        if (uploads === 1) throw new ApiError(404, 'not_found', 'No such app.');
        return { sha256: 'ab'.repeat(32), bytes: 2048, stored: true };
      }),
      applyManifest: vi
        .fn()
        .mockResolvedValueOnce(applied({ created: true, clientSecret: 'sec_once' }))
        .mockResolvedValueOnce(applied()),
    });
    const steps: string[] = [];
    const deployed = await deployApp(
      CREDENTIALS,
      { folder: '/app', source: HOSTED, publish: true },
      { api, onStep: (line) => steps.push(line) },
    );

    expect(api.bundleHostedApp).toHaveBeenCalledWith('/app', 'src/index.ts');
    expect(api.uploadBundle).toHaveBeenCalledTimes(2);
    expect(api.applyManifest).toHaveBeenCalledTimes(2);
    // The release names its code; the draft before it named none.
    const [, release] = vi.mocked(api.applyManifest).mock.calls;
    expect(release![1]).toContain('ab'.repeat(32));
    expect(release![2]).toBe(true);
    expect(deployed.result).toMatchObject({ created: true, clientSecret: 'sec_once' });
    expect(deployed.hosted).toMatchObject({ bytes: 2048 });
    expect(steps).toEqual([
      'Bundling src/index.ts',
      'Registered cl_1 as a draft, to keep its code under.',
    ]);
  });

  it('stops on any other upload failure, registering nothing', async () => {
    const api = stubs({
      uploadBundle: vi.fn(async () => {
        throw new ApiError(413, 'too_large', 'The code is over 3 MB.');
      }),
    });
    await expect(
      deployApp(CREDENTIALS, { folder: '/app', source: HOSTED, publish: false }, { api }),
    ).rejects.toThrow('over 3 MB');
    expect(api.applyManifest).not.toHaveBeenCalled();
  });

  it('refuses a broken manifest before asking the API anything', async () => {
    const api = stubs();
    await expect(
      deployApp(CREDENTIALS, { folder: '/app', source: '[app]\n', publish: false }, { api }),
    ).rejects.toThrow();
    expect(api.applyManifest).not.toHaveBeenCalled();
  });
});

describe('deployLines', () => {
  it('says how to publish a draft, in the words given', () => {
    const draft = { result: applied(), slug: 'size-guide', publish: false, hosted: null };
    expect(deployLines(draft).join('\n')).toContain('Add --publish when ready.');
    expect(
      deployLines(draft, 'Call app_deploy with publish: true when ready.').join('\n'),
    ).toContain('publish: true');
    expect(deployLines({ ...draft, publish: true }).join('\n')).not.toContain('draft');
  });

  it('says which shops take the release and which are asked', () => {
    const lines = deployLines({
      result: applied({ installations: { advanced: 2, pending: 1 } }),
      slug: 'size-guide',
      publish: true,
      hosted: null,
    }).join('\n');
    expect(lines).toContain('2 shop(s) now run this release');
    expect(lines).toContain('1 shop(s) keep the release they approved');
  });
});

describe('submitLines', () => {
  it('names a listing published at once, and where to follow it', () => {
    expect(
      submitLines(
        'size-guide',
        { version: 3, state: 'published', name: 'Size Guide', submittedAt: null },
        'https://admin.storeware.ai/',
      ),
    ).toEqual([
      'Listing version 3 of size-guide is published. It needed no reviewer.',
      '  Follow it at https://admin.storeware.ai/developer/size-guide/review',
    ]);
  });
});
