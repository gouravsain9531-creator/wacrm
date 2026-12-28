import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startEarly, tracking } from './client'

const fetchMock = vi.fn()

beforeEach(() => {
  let n = 0
  fetchMock.mockReset().mockImplementation(async () => Response.json({ answer: ++n }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('asking early for what a screen shows first', () => {
  it('asks once, and the screen picks up the answer once', async () => {
    startEarly('/calls')
    expect(await tracking('queue', { tab: 'new' })).toEqual({ answer: 1 })
    expect(await tracking('queue', { tab: 'new' })).toEqual({ answer: 2 })
  })

  it('never shows an early answer after another call, for another list, or late', async () => {
    startEarly('/calls')
    await tracking('save-call', { lead_id: 'x' })
    expect(await tracking('queue', { tab: 'new' })).toEqual({ answer: 3 })

    startEarly('/calls')
    expect(await tracking('queue', { tab: 'followup' })).toEqual({ answer: 5 })

    vi.useFakeTimers()
    startEarly('/tracking')
    vi.advanceTimersByTime(6_000)
    expect(await tracking('dashboard')).toEqual({ answer: 7 })
  })

  it('asks again when the early request failed', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    startEarly('/tracking')
    expect(await tracking('dashboard')).toEqual({ answer: 1 })
  })

  it('stays quiet on every other page', () => {
    for (const path of ['/reception', '/inbox', '/dashboard']) startEarly(path)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
