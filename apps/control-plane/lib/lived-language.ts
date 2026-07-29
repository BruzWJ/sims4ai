/**
 * Turning what the game reports into what a person would notice.
 *
 * THE RULE THAT SHAPES THIS FILE: there is no table of motives, moods, traits, skills or rooms
 * anywhere in it. Every one of those is an OPEN SET — a pack can add a motive nobody has seen
 * (`vampire_power` is already live), and a catalogue would silently render the next one as
 * nothing. Every function here is total over an arbitrary identifier.
 *
 * The thresholds are not constants either. They are the SAME per-Sim `criticalNeed`/`comfortNeed`
 * the drive scorer uses, passed in — so the word the Sim reads and the urgency the survival
 * fallback acts on can never disagree. They used to: `needTag` hardcoded 20/40/70 while the
 * scorer used 20/55, so a Sim configured with a different comfort felt "okay" about a motive the
 * fallback was already treating as urgent.
 */

/**
 * Split an engine identifier into its words.
 *
 * Camel boundaries are preserved deliberately: lowercasing first (as the old `humanizeEnum` did)
 * turns `VampirePower` into the single mashed token `vampirepower`, and the wire schema for
 * `needs` is `z.record(z.string(), …)` — it constrains neither case nor shape.
 */
export function identifierWords(value: string): string[] {
  const bare = value.includes('.') ? value.slice(value.lastIndexOf('.') + 1) : value
  return bare
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z\d]+/)
    .map((word) => word.toLowerCase())
    .filter(Boolean)
}

/** An identifier as a person would say it: `vampire_power` → `Vampire Power`. */
export function humanizeIdentifier(value: string): string {
  const words = identifierWords(value)
  if (words.length === 0) return ''
  if (words.length === 1 && words[0] === 'youngadult') return 'Young Adult'
  return words.map((w) => w[0]!.toUpperCase() + w.slice(1)).join(' ')
}

/**
 * What a motive is called when it speaks up.
 *
 * A greedy prefix strip in the mod can reduce a commodity key to a stub, and two commodities can
 * collide onto one name, so anything too short or too long to be a thing a person notices becomes
 * the honest generic rather than a mashed token.
 */
function motiveTopic(key: string): string {
  const name = humanizeIdentifier(key)
  return name.length < 2 || name.length > 40 ? 'Something in you' : name
}

/** How loudly one motive is speaking, from the Sim's own thresholds. 0 = loudest, 3 = silent. */
export function motivePressure(value: number, critical: number, comfort: number): 0 | 1 | 2 | 3 {
  if (value < critical) return 0
  if (value >= comfort) return 3
  // Between the two, split once so "starting to nag" is distinguishable from "getting hard to
  // ignore" without inventing a precision the Sim does not have.
  return value < (critical + comfort) / 2 ? 1 : 2
}

/**
 * Everything the body is currently saying, loudest first — and nothing it is not saying.
 *
 * A motive at or above comfort is SILENT. That is the single largest register change: a person
 * does not think "bladder: okay", they think about their bladder only when it wants something.
 * It is also information-safe, because a silent motive is exactly one the Sim would not act on.
 */
export function feltMotives(
  needs: Readonly<Record<string, number>>,
  critical: number,
  comfort: number,
): string[] {
  const speaking = new Map<string, { topic: string; band: 0 | 1 | 2 }>()
  for (const [key, value] of Object.entries(needs)) {
    if (!Number.isFinite(value)) continue
    const band = motivePressure(value, critical, comfort)
    if (band === 3) continue
    const topic = motiveTopic(key)
    // Two keys can humanise to one topic; the loudest reading wins so a collision speaks once.
    const seen = speaking.get(topic.toLowerCase())
    if (seen === undefined || band < seen.band) speaking.set(topic.toLowerCase(), { topic, band })
  }
  const byBand: [string[], string[], string[]] = [[], [], []]
  for (const { topic, band } of speaking.values()) byBand[band].push(topic)
  for (const group of byBand) group.sort()

  const lines: string[] = []
  for (const topic of byBand[0]) lines.push(`${topic} is loud enough that you cannot think past it.`)
  if (byBand[1].length > 0) lines.push(`${joinWords(byBand[1])} ${verb(byBand[1])} pulling at you.`)
  if (byBand[2].length > 0) {
    lines.push(`${joinWords(byBand[2])} ${verb(byBand[2])} at the edge of your attention.`)
  }
  return lines
}

const verb = (items: readonly string[]): string => (items.length === 1 ? 'is' : 'are')

/** `a`, `a and b`, `a, b and c` — the way a person lists things. */
export function joinWords(items: readonly string[]): string {
  if (items.length === 0) return ''
  if (items.length === 1) return items[0]!
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

/**
 * A count as a person says it. Levels and skills arrive as `z.number().finite()` — FLOATS, not
 * ints — so this floors before speaking rather than saying "four point zero steps".
 */
const SMALL = [
  'no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
] as const
export function countWord(value: number): string {
  const n = Math.max(0, Math.floor(value))
  return n < SMALL.length ? SMALL[n]! : String(n)
}

/**
 * Money as a person knows it: roughly, and without the game's currency glyph.
 *
 * `§` is authored in our own mod (`life_actions.py`), not by the game, so it is ours to stop
 * printing. A person knows their balance approximately, and the exact figure is never what a
 * decision turns on — but the ORDER of magnitude is, so it is preserved.
 */
export function feltMoney(funds: number): string {
  const n = Math.round(funds)
  if (n <= 0) return 'You have nothing left to spend.'
  if (n < 100) return `You have almost nothing left — ${n} or so.`
  return `You have about ${n.toLocaleString('en-US')} to your name.`
}
