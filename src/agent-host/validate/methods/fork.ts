// Fork-specific request validators (`antigravity.*`, `localApi.*`, `designTemplates.*`, `knowledge.*`, `batchTasks.*`).

import type { AntigravityProxyMode, AntigravityProxySaveInput } from '@shared/antigravity-proxy'
import { isLocalApiMaxMode, type LocalApiSaveInput } from '@shared/local-api'
import type { AgentId } from '@shared/thread'
import { invalidParams } from '../../errors'
import { agentId, fields, none, optionalFlag, string } from '../fields'
import type { ValidatorsOf } from './types'

export function forkValidators(): ValidatorsOf<
  'antigravity' | 'localApi' | 'designTemplates' | 'knowledge' | 'batchTasks'
> {
  return {
    'antigravity.accounts': (params) => {
      if (params === undefined || params === null) return {}
      const o = fields(params)
      const refresh = optionalFlag(o, 'refresh')
      return refresh === undefined ? {} : { refresh }
    },
    'antigravity.failover.save': (params) => {
      const o = fields(params)
      if (typeof o.enabled !== 'boolean') {
        throw invalidParams('enabled must be a boolean')
      }
      if (!Array.isArray(o.order)) {
        throw invalidParams('order must be an array')
      }
      if (o.order.length > 64) {
        throw invalidParams('order must have at most 64 items')
      }
      const order: AgentId[] = []
      for (const item of o.order) {
        order.push(agentId({ agentId: item }))
      }
      return { enabled: o.enabled, order }
    },
    'antigravity.proxy.status': () => ({}),
    'antigravity.proxy.probe': () => ({}),
    'antigravity.proxy.installCore': () => ({}),
    'antigravity.proxy.refreshSubscription': (params) => {
      if (params === undefined || params === null) return {}
      const o = fields(params)
      if (o.subscriptionUrl === undefined) return {}
      if (typeof o.subscriptionUrl !== 'string' || o.subscriptionUrl.length > 65_536) {
        throw invalidParams('subscriptionUrl must be a string of at most 65536 characters')
      }
      return { subscriptionUrl: o.subscriptionUrl }
    },
    'antigravity.proxy.selectNode': (params) => {
      const o = fields(params)
      return { nodeName: string(o, 'nodeName', 512) }
    },
    'antigravity.proxy.save': (params) => {
      const o = fields(params)
      const out: AntigravityProxySaveInput = {}
      if (o.mode !== undefined) {
        if (o.mode !== 'inherit' && o.mode !== 'custom' && o.mode !== 'subscription') {
          throw invalidParams('mode must be one of "inherit", "custom", "subscription"')
        }
        out.mode = o.mode as AntigravityProxyMode
      }
      if (o.customUrl !== undefined) {
        if (typeof o.customUrl !== 'string' || o.customUrl.length > 2048) {
          throw invalidParams('customUrl must be a string of at most 2048 characters')
        }
        const trimmed = o.customUrl.trim()
        if (trimmed) {
          const parsed = URL.parse(trimmed)
          if (
            !parsed ||
            !['http:', 'https:', 'socks5:', 'socks5h:', 'socks:'].includes(parsed.protocol) ||
            !parsed.hostname
          ) {
            throw invalidParams('customUrl must be a valid http(s) or socks5 proxy URL')
          }
        }
        out.customUrl = trimmed
      }
      if (o.noProxy !== undefined) {
        if (typeof o.noProxy !== 'string' || o.noProxy.length > 2048) {
          throw invalidParams('noProxy must be a string of at most 2048 characters')
        }
        out.noProxy = o.noProxy
      }
      if (o.subscriptionUrl !== undefined) {
        if (typeof o.subscriptionUrl !== 'string' || o.subscriptionUrl.length > 65_536) {
          throw invalidParams('subscriptionUrl must be a string of at most 65536 characters')
        }
        out.subscriptionUrl = o.subscriptionUrl
      }
      if (o.selectedNode !== undefined) {
        if (
          o.selectedNode !== null &&
          (typeof o.selectedNode !== 'string' || o.selectedNode.length > 512)
        ) {
          throw invalidParams('selectedNode must be null or a string of at most 512 characters')
        }
        out.selectedNode = o.selectedNode
      }
      if (o.localPort !== undefined) {
        if (
          typeof o.localPort !== 'number' ||
          !Number.isInteger(o.localPort) ||
          o.localPort < 1024 ||
          o.localPort > 65535
        ) {
          throw invalidParams('localPort must be an integer between 1024 and 65535')
        }
        out.localPort = o.localPort
      }
      if (o.accountProxies !== undefined) {
        if (
          typeof o.accountProxies !== 'object' ||
          o.accountProxies === null ||
          Array.isArray(o.accountProxies)
        ) {
          throw invalidParams('accountProxies must be an object')
        }
        const entries = Object.entries(o.accountProxies as Record<string, unknown>)
        if (entries.length > 64) {
          throw invalidParams('accountProxies may contain at most 64 entries')
        }
        const map: Record<string, string> = {}
        for (const [k, v] of entries) {
          if (typeof v !== 'string' || v.length > 2048) {
            throw invalidParams(`accountProxies.${k} must be a string of at most 2048 characters`)
          }
          const trimmed = v.trim()
          if (trimmed) {
            const parsed = URL.parse(trimmed)
            if (
              !parsed ||
              !['http:', 'https:', 'socks5:', 'socks5h:', 'socks:'].includes(parsed.protocol) ||
              !parsed.hostname
            ) {
              throw invalidParams(`accountProxies.${k} must be a valid proxy URL`)
            }
          }
          map[k] = trimmed
        }
        out.accountProxies = map
      }
      return out
    },
    'localApi.status': () => ({}),
    'localApi.rotateToken': () => ({}),
    'localApi.save': (params) => {
      const o = fields(params)
      const out: LocalApiSaveInput = {}
      if (o.enabled !== undefined) {
        if (typeof o.enabled !== 'boolean') {
          throw invalidParams('enabled must be a boolean')
        }
        out.enabled = o.enabled
      }
      if (o.port !== undefined) {
        if (
          o.port !== null &&
          (typeof o.port !== 'number' ||
            !Number.isInteger(o.port) ||
            o.port < 1024 ||
            o.port > 65535)
        ) {
          throw invalidParams('port must be null or an integer between 1024 and 65535')
        }
        out.port = o.port
      }
      if (o.maxMode !== undefined) {
        if (!isLocalApiMaxMode(o.maxMode)) {
          throw invalidParams('maxMode must be one of "read-only", "auto", "full-access"')
        }
        out.maxMode = o.maxMode
      }
      if (o.allowSendToUserSessions !== undefined) {
        if (typeof o.allowSendToUserSessions !== 'boolean') {
          throw invalidParams('allowSendToUserSessions must be a boolean')
        }
        out.allowSendToUserSessions = o.allowSendToUserSessions
      }
      return out
    },
    'designTemplates.list': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      return {
        ...(typeof o.query === 'string' ? { query: o.query.slice(0, 200) } : {}),
        ...(typeof o.category === 'string' ? { category: o.category.slice(0, 80) } : {}),
        ...(o.vibe === 'light' || o.vibe === 'dark' ? { vibe: o.vibe } : {}),
        ...(typeof o.forceRefresh === 'boolean' ? { forceRefresh: o.forceRefresh } : {}),
      }
    },
    'designTemplates.get': (params) => {
      const o = fields(params)
      return { slug: string(o, 'slug', 80) }
    },
    'designTemplates.createCanvas': (params) => {
      const o = fields(params)
      const slug = string(o, 'slug', 80)
      const deviceIds = Array.isArray(o.deviceIds)
        ? o.deviceIds.filter((d): d is string => typeof d === 'string' && d.length <= 40)
        : undefined
      return {
        slug,
        ...(typeof o.projectPath === 'string' && o.projectPath.trim()
          ? { projectPath: o.projectPath.trim() }
          : {}),
        ...(deviceIds ? { deviceIds } : {}),
        ...(typeof o.title === 'string' && o.title.trim()
          ? { title: o.title.trim().slice(0, 120) }
          : {}),
      }
    },
    'knowledge.status': none,
    'knowledge.scan': none,
    'knowledge.rebuildIndex': none,
    'knowledge.search': (params) => {
      const o = fields(params)
      return {
        query: typeof o.query === 'string' ? o.query.slice(0, 400) : '',
        ...(typeof o.limit === 'number' && Number.isInteger(o.limit) && o.limit > 0
          ? { limit: Math.min(o.limit, 100) }
          : {}),
      }
    },
    'knowledge.readPage': (params) => {
      const o = fields(params)
      return { idOrPath: string(o, 'idOrPath', 260) }
    },
    'knowledge.writePage': (params) => {
      const o = fields(params)
      return {
        ...(typeof o.id === 'string' && o.id.trim() ? { id: o.id.trim().slice(0, 80) } : {}),
        path: string(o, 'path', 260),
        title: string(o, 'title', 200),
        source: typeof o.source === 'string' ? o.source.slice(0, 80) : 'default',
        sourcePath: typeof o.sourcePath === 'string' ? o.sourcePath.slice(0, 400) : '',
        sourceHash: typeof o.sourceHash === 'string' ? o.sourceHash.slice(0, 128) : '',
        tags: Array.isArray(o.tags)
          ? o.tags.filter((t): t is string => typeof t === 'string').slice(0, 50)
          : [],
        summary: typeof o.summary === 'string' ? o.summary.slice(0, 1000) : '',
        body: typeof o.body === 'string' ? o.body.slice(0, 500_000) : '',
      }
    },
    'knowledge.filterByTags': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const list = (v: unknown) =>
        Array.isArray(v)
          ? v.filter((x): x is string => typeof x === 'string').slice(0, 50)
          : undefined
      return {
        ...(list(o.all) ? { all: list(o.all) } : {}),
        ...(list(o.any) ? { any: list(o.any) } : {}),
        ...(list(o.none) ? { none: list(o.none) } : {}),
      }
    },
    'batchTasks.list': none,
    'batchTasks.start': (params) => {
      const o = fields(params)
      const prompt = string(o, 'prompt', 50_000)
      if (!Array.isArray(o.folders) || o.folders.length === 0) {
        throw invalidParams('folders must be a non-empty array')
      }
      const folders = o.folders.filter(
        (f): f is string => typeof f === 'string' && f.trim().length > 0,
      )
      if (folders.length === 0) throw invalidParams('folders must contain valid paths')
      return {
        ...(typeof o.title === 'string' && o.title.trim()
          ? { title: o.title.trim().slice(0, 120) }
          : {}),
        prompt,
        folders,
        ...(typeof o.agentId === 'string' && o.agentId.trim()
          ? { agentId: agentId({ agentId: o.agentId }) }
          : {}),
        ...(typeof o.model === 'string' ? { model: o.model.slice(0, 120) } : {}),
        ...(typeof o.concurrency === 'number' && Number.isInteger(o.concurrency)
          ? { concurrency: Math.max(1, Math.min(8, o.concurrency)) }
          : {}),
        ...(Array.isArray(o.expectedFiles)
          ? {
              expectedFiles: o.expectedFiles
                .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
                .slice(0, 50),
            }
          : {}),
      }
    },
    'batchTasks.cancel': (params) => {
      const o = fields(params)
      return { id: string(o, 'id', 80) }
    },
  }
}
