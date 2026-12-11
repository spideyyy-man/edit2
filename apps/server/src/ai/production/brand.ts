import fs from 'node:fs';
import path from 'node:path';
import type { TextStyle } from '@cutroom/shared';
import type { Ctx } from '../../http';
import { FONTS_DIR } from '../design';
import type { BrandContext } from '../creative';

/** Client brand profiles at work: what a production's client contributes to the prompts, the film design and the type. */

let families: string[] | undefined;
/** The font families EDIT2 bundles (skills-assets/fonts/fonts.json): the only ones a client may pick. */
export function bundledFonts(): string[] {
  return (families ??= Object.keys(JSON.parse(fs.readFileSync(path.join(FONTS_DIR, 'fonts.json'), 'utf8'))).sort());
}

interface ClientBrandRow {
  name: string; tone: string; colors: string[]; fonts: string[]; references: string; notes: string; liked: string[]; disliked: string[];
}

/** The production's client as a BrandContext; null when it has none. */
export async function brandFor(ctx: Ctx, production: { client_id: string | null }): Promise<BrandContext | null> {
  if (!production.client_id) return null;
  const [c] = await ctx.db.query<ClientBrandRow>(
    `SELECT name, tone, colors, fonts, "references", notes, liked, disliked FROM clients WHERE id=$1`, [production.client_id]);
  return c ? { name: c.name, tone: c.tone, colors: c.colors, fonts: c.fonts, references: c.references, notes: c.notes, liked: c.liked, disliked: c.disliked } : null;
}

/**
 * What a brand overrides in a text style: the first colour is the title colour, the second the accent (only where the
 * style has one), the first font the face. Captions keep their own text colour so they stay readable on any footage.
 */
export function brandOverride(brand: Pick<BrandContext, 'colors' | 'fonts'> | null | undefined, style: Partial<TextStyle>, title: boolean): Partial<TextStyle> {
  const [color, accent] = brand?.colors ?? [];
  const font = brand?.fonts?.[0];
  return { ...(font ? { font } : {}), ...(accent && style.accent ? { accent } : {}), ...(title && color ? { color } : {}) };
}

/** The blueprint's art direction with the client's colours as its palette (unchanged without a client or colours). */
export function brandDirection<D extends { palette: string[] }>(direction: D | undefined, brand: Pick<BrandContext, 'colors'> | null): D | undefined {
  return direction && brand?.colors?.length ? { ...direction, palette: brand.colors } : direction;
}

const KEEP = 20;

/** Adds a person's note to the production's client as a liked / disliked example, keeping the newest 20. No client: no-op. */
export async function rememberNote(ctx: Ctx, productionId: string, kind: 'liked' | 'disliked', note: string | undefined): Promise<void> {
  const text = note?.trim().slice(0, 500);
  if (!text) return;
  const col = kind === 'liked' ? 'liked' : 'disliked'; // the column name is fixed here, never from input
  await ctx.db.query(
    `UPDATE clients SET ${col} = (array_append(${col}, $2::text))[greatest(1, cardinality(${col}) + 1 - ${KEEP - 1}):cardinality(${col}) + 1], updated_at=now()
      WHERE id=(SELECT client_id FROM productions WHERE id=$1)`, [productionId, text]);
}
