import { describe, expect, it } from 'vitest'
import { ANY_HOSPITAL, canOpenPage, parseRemembered, type MenuState } from './menu'

const HOSPITAL_ITEMS = ['/tracking', '/calls', '/reception']
const seen = (state: MenuState) => HOSPITAL_ITEMS.filter((p) => canOpenPage(state, p))

const blank: MenuState = { accountId: null, role: null, isHospital: null, remembered: null }
const owner = { accountId: 'srk', role: 'owner' } as const

describe('hospital menu items', () => {
  it('stay visible for the owner through every step of a refresh', () => {
    const steps: MenuState[] = [
      { ...blank, remembered: owner },
      { ...blank, ...owner, remembered: owner },
      { ...blank, ...owner, remembered: owner, isHospital: true },
    ]
    for (const step of steps) expect(seen(step)).toEqual(HOSPITAL_ITEMS)
  })

  it('stay visible after switching to another hospital', () => {
    const remembered = { accountId: ANY_HOSPITAL, role: 'owner' } as const
    expect(seen({ ...blank, accountId: 'amritam', role: 'owner', remembered })).toEqual(HOSPITAL_ITEMS)
  })

  it('stay visible when the hospital list fails to load', () => {
    expect(seen({ ...blank, ...owner, remembered: owner })).toEqual(HOSPITAL_ITEMS)
  })

  it('never flash up and vanish on a first visit', () => {
    expect(seen(blank)).toEqual([])
    expect(seen({ ...blank, ...owner })).toEqual([])
    expect(seen({ ...blank, ...owner, isHospital: true })).toEqual(HOSPITAL_ITEMS)
  })

  it('stay away from an account that is not a hospital', () => {
    const plain = { ...blank, ...owner, isHospital: false, remembered: owner }
    expect(seen(plain)).toEqual([])
    expect(canOpenPage({ ...plain, role: 'caller' }, '/dashboard')).toBe(true)
    expect(seen({ ...blank, accountId: 'other', role: 'owner', remembered: owner })).toEqual([])
  })

  it('follow the real role, not the remembered one', () => {
    const caller: MenuState = { accountId: 'srk', role: 'caller', isHospital: true, remembered: owner }
    expect(seen(caller)).toEqual(['/calls'])
    expect(canOpenPage(caller, '/dashboard')).toBe(false)
    expect(seen({ ...blank, accountId: 'srk', role: 'reception' })).toEqual(['/reception'])
  })

  it('reads back only what was stored whole', () => {
    expect(parseRemembered('srk owner')).toEqual(owner)
    expect(parseRemembered(null)).toBeNull()
    expect(parseRemembered('srk')).toBeNull()
  })
})
