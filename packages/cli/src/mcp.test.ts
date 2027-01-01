import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import { answer, docsMarkdownUrl, findOperations, searchIndex, TOOLS, type McpApi } from './mcp';

const INDEX = `# Storeware Docs

- [Verifying requests](https://storeware.ai/docs/webhooks/verifying.md): How every call from Storeware to your app is signed, and how to check it.
- [App Bridge](https://storeware.ai/docs/extensions/app-bridge.md): Toasts, the title bar and the save bar.
- [Test payments](https://storeware.ai/docs/get-started/test-payments.md): No money moves.
- Theme reference
  - [Tokens](https://storeware.ai/docs/themes/reference/tokens.md): The values a theme may set.
`;

const context = {
  fetchImpl: (async (url: string) =>
    String(url).endsWith('/llms.txt')
      ? new Response(INDEX)
      : new Response(
          '# Verifying requests\n\nEvery request is signed.',
        )) as unknown as typeof fetch,
  cwd: '/nowhere',
  credentials: async () => {
    throw new Error('Not signed in.');
  },
};

describe('storeware mcp', () => {
  it('answers the handshake with its tools', async () => {
    const hello = await answer(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      context,
      '1.0.0-beta.0',
    );
    expect(hello).toMatchObject({
      id: 1,
      result: { protocolVersion: '2025-03-26', serverInfo: { name: 'storeware' } },
    });
    const listed = (await answer(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      context,
      'x',
    )) as {
      result: { tools: { name: string }[] };
    };
    expect(listed.result.tools.map((tool) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));
    expect(TOOLS.map((tool) => tool.name)).toEqual([
      'search_docs',
      'read_docs_page',
      'manifest_schema',
      'api_operation',
      'validate',
      'preflight',
      'webhook_trigger',
      'store_create',
      'store_seed',
      'test_order',
      'app_deploy',
      'app_submit',
    ]);
    // Every tool says whether it only reads, so a client may ask before the rest.
    for (const tool of TOOLS) expect(typeof tool.annotations.readOnlyHint).toBe('boolean');
    expect(TOOLS.filter((tool) => !tool.annotations.readOnlyHint).map((t) => t.name)).toEqual([
      'webhook_trigger',
      'store_create',
      'store_seed',
      'test_order',
      'app_deploy',
      'app_submit',
    ]);
  });

  it('sends nothing back for a notification', async () => {
    expect(
      await answer({ jsonrpc: '2.0', method: 'notifications/initialized' }, context, 'x'),
    ).toBeNull();
  });

  it('searches the docs index and reads a page as Markdown', async () => {
    expect(searchIndex(INDEX, 'verify signed')[0]).toContain('webhooks/verifying');
    // A page listed under another is indented, and is still a page.
    expect(searchIndex(INDEX, 'theme tokens')[0]).toMatch(/^- \[Tokens\]/);
    const read = await answer(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'read_docs_page', arguments: { path: '/webhooks/verifying' } },
      },
      context,
      'x',
    );
    expect(JSON.stringify(read)).toContain('Every request is signed.');
  });

  it('reads only the docs', () => {
    expect(docsMarkdownUrl('/webhooks/verifying')).toBe(
      'https://storeware.ai/docs/webhooks/verifying.md',
    );
    expect(docsMarkdownUrl('https://storeware.ai/docs/webhooks/verifying.md')).toBe(
      'https://storeware.ai/docs/webhooks/verifying.md',
    );
    expect(docsMarkdownUrl('/')).toBe('https://storeware.ai/docs/index.md');
    expect(() => docsMarkdownUrl('https://evil.example/docs/x')).toThrow();
    expect(() => docsMarkdownUrl('/../../etc')).toThrow();
  });

  it('finds an operation by its id first, then by words', () => {
    const document = {
      paths: {
        '/api/v1/stores/{storeId}/products': {
          get: { operationId: 'listProducts', summary: 'List products' },
          post: { operationId: 'createProduct', summary: 'Create a product' },
        },
      },
    };
    expect(findOperations(document, 'listproducts')).toEqual([
      expect.objectContaining({ method: 'GET', operationId: 'listProducts' }),
    ]);
    expect(findOperations(document, 'create product')[0]).toMatchObject({
      operationId: 'createProduct',
    });
  });

  it('answers a failed tool with what went wrong, for the agent to read', async () => {
    const failed = (await answer(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'validate', arguments: {} } },
      context,
      'x',
    )) as { result: { isError: boolean; content: { text: string }[] } };
    expect(failed.result.isError).toBe(true);
    expect(failed.result.content[0]!.text).toContain('No manifest');
  });
});

const CREDENTIALS = {
  apiUrl: 'https://api.storeware.ai',
  adminUrl: 'https://admin.storeware.ai/',
  token: 'tok',
  organizationId: 'org_1',
};

const MANIFEST = `[app]
slug = "size-guide"
name = "Size Guide"

[oauth]
scopes = ["products:read"]
redirect_uris = ["https://example.com/callback"]
`;

async function appFolder(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'storeware-mcp-'));
  await writeFile(join(folder, 'storeware.app.toml'), MANIFEST, 'utf8');
  return folder;
}

const STORES = [
  { id: 'store_1', name: 'First', handle: 'first-dev' },
  { id: 'store_2', name: 'Second', handle: 'second-dev' },
];

function signedIn(api: Partial<McpApi>, cwd = '/nowhere') {
  return {
    ...context,
    cwd,
    credentials: async () => CREDENTIALS,
    api: { listDevelopmentStores: vi.fn(async () => STORES), ...api } as McpApi,
  };
}

async function call(name: string, args: Record<string, unknown>, at: ReturnType<typeof signedIn>) {
  const result = (await answer(
    { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } },
    at,
    'x',
  )) as { result: { isError?: boolean; content: { text: string }[] } };
  return { text: result.result.content[0]!.text, isError: result.result.isError === true };
}

describe('storeware mcp, from nothing to a submitted app', () => {
  it('makes a development store by name, and says it never opens', async () => {
    const createDevelopmentStore = vi.fn(async (_c: unknown, name: string) => ({
      id: 'store_3',
      name,
      handle: 'size-guide-test',
    }));
    const made = await call(
      'store_create',
      { name: 'Size guide test' },
      signedIn({ createDevelopmentStore }),
    );
    expect(createDevelopmentStore).toHaveBeenCalledWith(CREDENTIALS, 'Size guide test');
    expect(made.isError).toBe(false);
    expect(made.text).toContain('size-guide-test');
    expect(made.text).toContain('test payments only');

    const unnamed = await call('store_create', {}, signedIn({ createDevelopmentStore }));
    expect(unnamed.isError).toBe(true);
    expect(createDevelopmentStore).toHaveBeenCalledTimes(1);
  });

  it('seeds the store named, or the first', async () => {
    const seedDevelopmentStore = vi.fn(async () => ({
      products: 12,
      customers: 5,
      alreadySeeded: false,
    }));
    const at = signedIn({ seedDevelopmentStore });
    expect((await call('store_seed', { store: 'second-dev' }, at)).text).toContain(
      'Added 12 products and 5 customers to second-dev',
    );
    expect(seedDevelopmentStore).toHaveBeenLastCalledWith(CREDENTIALS, 'store_2');
    await call('store_seed', {}, at);
    expect(seedDevelopmentStore).toHaveBeenLastCalledWith(CREDENTIALS, 'store_1');

    const nowhere = await call('store_seed', { store: 'gone' }, at);
    expect(nowhere).toMatchObject({ isError: true });
    expect(nowhere.text).toContain('No development store called gone');
  });

  it('points at store_create when there is no development store yet', async () => {
    const none = await call(
      'store_seed',
      {},
      signedIn({ listDevelopmentStores: vi.fn(async () => []), seedDevelopmentStore: vi.fn() }),
    );
    expect(none.isError).toBe(true);
    expect(none.text).toContain('store_create');
  });

  it('places a test order, paid by a test payment that ends as asked', async () => {
    const createTestOrder = vi.fn(async () => ({
      orderId: 'o_1',
      orderNumber: 1001,
      paid: false,
      payment: 'declined' as const,
    }));
    const at = signedIn({ createTestOrder });
    const placed = await call('test_order', { pay: 'decline' }, at);
    expect(createTestOrder).toHaveBeenLastCalledWith(CREDENTIALS, 'store_1', false, 'decline');
    expect(placed.text).toContain('Placed order 1001 on first-dev');
    expect(placed.text).toContain('declined');

    await call('test_order', { paid: true, store: 'store_2' }, at);
    expect(createTestOrder).toHaveBeenLastCalledWith(CREDENTIALS, 'store_2', true, undefined);

    // A mistyped outcome places nothing.
    const wrong = await call('test_order', { pay: 'maybe' }, at);
    expect(wrong.isError).toBe(true);
    expect(createTestOrder).toHaveBeenCalledTimes(2);
  });

  it('deploys the manifest in the folder as a draft unless told to publish', async () => {
    const folder = await appFolder();
    const deploy = vi.fn(
      async (_c: unknown, input: { folder: string; source: string; publish: boolean }) => ({
        slug: 'size-guide',
        publish: input.publish,
        hosted: null,
        result: {
          pluginId: 'pl_1',
          clientId: 'cl_1',
          created: true,
          scopes: ['products:read'],
          extensions: 0,
          mcpTools: 0,
          removedScopes: [],
          release: { id: 'r_1', version: 1, created: true },
        },
      }),
    );
    const at = { ...signedIn({ deployApp: deploy }, folder) };
    const drafted = await call('app_deploy', {}, at);
    expect(deploy).toHaveBeenLastCalledWith(
      CREDENTIALS,
      { folder, source: MANIFEST, publish: false },
      expect.objectContaining({ onStep: expect.any(Function) }),
    );
    expect(drafted.text).toContain('Registered cl_1');
    expect(drafted.text).toContain('publish: true');
    expect(drafted.text).not.toContain('--publish');

    await call('app_deploy', { publish: true }, at);
    expect(deploy).toHaveBeenLastCalledWith(
      CREDENTIALS,
      expect.objectContaining({ publish: true }),
      expect.anything(),
    );
  });

  it('says what deploying would need when there is no manifest', async () => {
    const deploy = vi.fn();
    const missing = await call('app_deploy', {}, signedIn({ deployApp: deploy }));
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('No manifest');
    expect(deploy).not.toHaveBeenCalled();
  });

  it("submits the folder's app for review, and says where to follow it", async () => {
    const folder = await appFolder();
    const submitListing = vi.fn(async () => ({
      version: 2,
      state: 'submitted',
      name: 'Size Guide',
      submittedAt: '2026-11-19T08:00:00Z',
      queuePosition: 3,
    }));
    const sent = await call('app_submit', {}, signedIn({ submitListing }, folder));
    expect(submitListing).toHaveBeenCalledWith(CREDENTIALS, 'size-guide');
    expect(sent.text).toContain('Listing version 2 of size-guide is waiting for a reviewer.');
    expect(sent.text).toContain('Place in the queue: 3.');
    expect(sent.text).toContain('https://admin.storeware.ai/developer/size-guide/review');
  });

  it('answers a refusal from the API in its own words', async () => {
    const submitListing = vi.fn(async () => {
      throw new ApiError(409, 'listing_incomplete', 'The listing has no privacy policy link.');
    });
    const refused = await call('app_submit', { app: 'size-guide' }, signedIn({ submitListing }));
    expect(refused).toEqual({ isError: true, text: 'The listing has no privacy policy link.' });
  });

  it('asks the person to sign in, rather than signing in itself', async () => {
    const out = await call(
      'store_create',
      { name: 'x' },
      { ...signedIn({}), credentials: context.credentials },
    );
    expect(out).toEqual({ isError: true, text: 'Not signed in.' });
    expect(TOOLS.map((tool) => tool.name)).not.toContain('login');
  });
});
