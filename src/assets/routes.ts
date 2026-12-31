import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { unavailable } from '../api/errors.ts'
import { AssetVersion, NewAsset, NewVersion, Search, SearchHit, SharedRole, VersionInfo } from './asset.ts'
import { Refused } from './errors.ts'
import type { Assets, AssetStore } from './store.ts'

const Id = z.object({ id: z.uuid() })
const Share = Id.extend({ team: z.string().min(1) })

export const bearerToken = (request: FastifyRequest): string => request.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? ''

export function assetRoutes(app: FastifyInstance, store: AssetStore): void {
  const typed = app.withTypeProvider<ZodTypeProvider>()
  const asCaller = <T>(request: FastifyRequest, use: (assets: Assets) => Promise<T>): Promise<T> => {
    return store.asUser(bearerToken(request), use).catch((err: unknown) => {
      if (err instanceof Refused) throw err
      return unavailable(err)
    })
  }

  typed.get(
    '/assets',
    { schema: { summary: 'Search the assets the caller may read', querystring: Search, response: { 200: z.array(SearchHit) } } },
    (request) => asCaller(request, (assets) => assets.search(request.query)),
  )

  typed.post(
    '/assets',
    { schema: { summary: 'Create an asset owned by one of the caller’s teams', body: NewAsset, response: { 201: AssetVersion } } },
    async (request, reply) => reply.code(201).send(await asCaller(request, (assets) => assets.create(request.body))),
  )

  typed.get(
    '/assets/:id',
    { schema: { summary: 'Read the current version', params: Id, response: { 200: AssetVersion } } },
    (request) => asCaller(request, (assets) => assets.read(request.params.id)),
  )

  typed.get(
    '/assets/:id/versions',
    { schema: { summary: 'List the versions, newest first', params: Id, response: { 200: z.array(VersionInfo) } } },
    (request) => asCaller(request, (assets) => assets.versions(request.params.id)),
  )

  typed.get(
    '/assets/:id/versions/:version',
    {
      schema: {
        summary: 'Read one version',
        params: Id.extend({ version: z.coerce.number().int().positive().max(2 ** 31 - 1) }),
        response: { 200: AssetVersion },
      },
    },
    (request) => asCaller(request, (assets) => assets.read(request.params.id, request.params.version)),
  )

  typed.post(
    '/assets/:id/versions',
    { schema: { summary: 'Add a version', params: Id, body: NewVersion, response: { 201: AssetVersion } } },
    async (request, reply) => reply.code(201).send(await asCaller(request, (assets) => assets.addVersion(request.params.id, request.body))),
  )

  typed.put(
    '/assets/:id/shares/:team',
    { schema: { summary: 'Share with another team', params: Share, body: z.object({ role: SharedRole }), response: { 204: z.null() } } },
    async (request, reply) => {
      await asCaller(request, (assets) => assets.share(request.params.id, request.params.team, request.body.role))
      return reply.code(204).send(null)
    },
  )

  typed.delete(
    '/assets/:id/shares/:team',
    { schema: { summary: 'Stop sharing with a team', params: Share, response: { 204: z.null() } } },
    async (request, reply) => {
      await asCaller(request, (assets) => assets.unshare(request.params.id, request.params.team))
      return reply.code(204).send(null)
    },
  )
}
