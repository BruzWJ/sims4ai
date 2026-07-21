import { describe, expect, it, vi } from 'vitest'

import {
  fetchOpenRouterModels,
  OpenRouterCatalogError,
  parseOpenRouterModels,
} from '../openrouter-models'

describe('parseOpenRouterModels', () => {
  it('returns a sorted, deduplicated, browser-safe catalog', () => {
    expect(
      parseOpenRouterModels({
        data: [
          {
            id: 'z/model',
            name: 'Zulu',
            supported_parameters: ['tools', 'tools', null],
            architecture: {
              input_modalities: ['text', 'image'],
              output_modalities: ['text'],
            },
            description: 'not part of the browser DTO',
          },
          {
            id: 'a/model',
            name: 'Alpha',
            supported_parameters: ['tools'],
            architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          },
          { id: 'z/model', name: 'Duplicate is ignored' },
          {
            id: 'image/model',
            name: 'Image only',
            supported_parameters: ['tools'],
            architecture: { input_modalities: ['text'], output_modalities: ['image'] },
          },
          {
            id: 'text/no-tools',
            name: 'No tools',
            supported_parameters: ['temperature'],
            architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          },
          { name: 'Missing id' },
          null,
        ],
      }),
    ).toEqual([
      {
        id: 'a/model',
        name: 'Alpha',
      },
      {
        id: 'z/model',
        name: 'Zulu',
      },
    ])
  })

  it('rejects a response without a model array', () => {
    expect(() => parseOpenRouterModels({ error: 'no data' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_RESPONSE' }),
    )
  })
})

describe('fetchOpenRouterModels', () => {
  it('authenticates server-side and disables caching', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({
          data: [
            {
              id: 'openai/gpt',
              name: 'GPT',
              supported_parameters: ['tools'],
              architecture: { input_modalities: ['text'], output_modalities: ['text'] },
            },
          ],
        }),
      )

    await expect(fetchOpenRouterModels('secret-key', { fetchImpl })).resolves.toHaveLength(1)
    const [, init] = fetchImpl.mock.calls[0] ?? []
    expect(init?.headers).toMatchObject({ authorization: 'Bearer secret-key' })
    expect(init?.cache).toBe('no-store')
  })

  it('classifies a rejected key without reading the upstream body', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('sensitive upstream detail', { status: 401 }))
    await expect(fetchOpenRouterModels('bad-key', { fetchImpl })).rejects.toMatchObject({
      code: 'KEY_REJECTED',
    })
  })

  it('classifies malformed JSON as an invalid response', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('{', { status: 200 }))
    await expect(fetchOpenRouterModels('key', { fetchImpl })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    })
  })

  it('aborts a slow catalog request', async () => {
    const fetchImpl = vi.fn<typeof fetch>((input, init) => {
      void input
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        )
      })
    })

    await expect(fetchOpenRouterModels('key', { fetchImpl, timeoutMs: 1 })).rejects.toEqual(
      new OpenRouterCatalogError('TIMEOUT'),
    )
  })

  it('keeps the timeout active while the response body is streaming', async () => {
    const fetchImpl = vi.fn<typeof fetch>((input, init) => {
      void input
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener('abort', () =>
                controller.error(new DOMException('Aborted', 'AbortError')),
              )
            },
          }),
          { status: 200 },
        ),
      )
    })

    await expect(fetchOpenRouterModels('key', { fetchImpl, timeoutMs: 1 })).rejects.toEqual(
      new OpenRouterCatalogError('TIMEOUT'),
    )
  })
})
