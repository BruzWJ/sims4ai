/**
 * The researcher's view of the menu must be the MODEL'S view of the menu. Rendered here for real,
 * through `react-dom/server`, because a panel that merely imports the same helper can still print
 * its own headings — and then the panel is evidence for a menu nobody was shown.
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { OfferedActionGroups, askedActionLabels } from '../../components/life/turn-panel'
import { groupActions, offeredActions } from '../actions'
import type { TurnLlmCall } from '../life'
import { EAT, SELL_APPLE } from './game-event.fixture'

const RECORDED_MENU = {
  dynamic: {
    entries: [
      { id: 'p1', label: 'Check Calendar', target: 'Phone', source: 'phone', category: '' },
      { ...EAT, category: 'appliance / fridge' },
      { id: 'h9', label: 'Cook Hot Dogs', target: 'Grill', source: 'here', category: 'grill' },
    ],
  },
  life: { entries: [SELL_APPLE] },
}

/** The only `<p>` elements the grouped list renders are its headings. */
function renderedHeadings(html: string): string[] {
  return [...html.matchAll(/<p [^>]*>([^<]*)<\/p>/g)].map((match) => match[1]!)
}

describe('the offered menu in the turn panel', () => {
  const offered = offeredActions(RECORDED_MENU)
  const html = renderToStaticMarkup(createElement(OfferedActionGroups, {
    offered, askedLabels: new Set([EAT.label]), ran: EAT.id,
  }))

  it('heads the researcher\'s list byte for byte the way the menu was grouped', () => {
    // The prompt no longer prints a menu — the options live in the tool schema — so the shared
    // truth the panel must match is the grouping itself, which is what the tool is built from.
    const headings = renderedHeadings(html)
    expect(headings).toEqual(groupActions(offered).flatMap((group) => [
      group.heading,
      ...group.sections.map((section) => section.heading).filter((heading) => heading !== ''),
    ]))
    expect(headings).toHaveLength(6)
  })

  it('groups the recorded menu it reads back, rather than replaying one flat list', () => {
    expect(renderedHeadings(html)[0]).toMatch(/^PHONE — /)
    expect(html.indexOf('Check Calendar')).toBeLessThan(html.indexOf('Eat Leftovers'))
  })

  it('names each object once — in the heading for the room, on the line everywhere else', () => {
    expect(html.match(/Fridge/g)).toHaveLength(1)
    expect(html).toContain('>Phone</span>')
  })

  it('still marks what the model asked for and what actually ran', () => {
    expect(html).toContain('asked')
    expect(html).toContain('ran')
  })

  /**
   * The reference the model answered with is positional in the SCREENED menu, and this panel shows
   * the raw pre-denylist one — so an entry the denylist stripped would shift it and the badge would
   * land on the wrong row. The echoed label is the part of the call that means the same in both.
   */
  it('finds what the model asked for by the label it echoed, not by its reference', () => {
    const asked = (label: string): Set<string> => askedActionLabels([{
      responseText: JSON.stringify({
        text: null,
        tool_calls: [{ name: 'act', args: { action_id: 'a0', label, reason: 'I eat.' } }],
      }),
    } as unknown as TurnLlmCall])
    const rows = (label: string) =>
      offeredActions(RECORDED_MENU).filter((action) => asked(label).has(action.label))

    expect(asked(EAT.label)).toEqual(new Set([EAT.label]))
    expect(rows(EAT.label)).toEqual([expect.objectContaining({ id: EAT.id })])
    // The gate takes back the WHOLE line, object and all (§9) — a row is keyed by its label, so
    // an echo that carries more than one still has to find the row it named.
    expect(rows('Check Calendar — Phone')).toEqual([expect.objectContaining({ id: 'p1' })])
  })
})
