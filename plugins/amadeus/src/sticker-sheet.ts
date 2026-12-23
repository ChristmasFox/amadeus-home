import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { describeImageFile } from 'openclaw/plugin-sdk/media-understanding-runtime';
import { directArtist } from './drawing-theater.js';

type SheetSize = { width: number; height: number };
export type StickerSheetDetail =
  | { reason: 'invalid_bytes' | 'decode' | 'splitter' }
  | (SheetSize & { reason: 'low_resolution' | 'wrong_aspect' | 'extra_cell' | 'unsupported' })
  | (SheetSize & { reason: 'cell_count'; count: number })
  | (SheetSize & { reason: 'damaged_cells'; count: number; rejected: number });

export class StickerSheetError extends Error {
  constructor(readonly detail: StickerSheetDetail) {
    super('invalid_sticker_sheet');
  }
}

const slice = String.raw`
import base64, io, json, sys
from PIL import Image, ImageChops, ImageFilter, ImageOps, ImageStat

def reject(image, reason):
    print(json.dumps(dict(reason=reason, width=image.width, height=image.height)))
    raise SystemExit

def cuts(projection, count):
    size = len(projection) / count
    pad = max(4, round(size / 80))
    result = [0]
    for i in range(1, count):
        center = round(i * size)
        for delta in range(round(size / 8)):
            choices = [center - delta, center + delta]
            gap = next((x for x in choices if not any(projection[x - pad:x + pad])), None)
            if gap:
                break
        result.append(gap or center)
    return result + [len(projection)]

def split(image, columns, rows, count):
    width, height = image.width / columns, image.height / rows
    if min(width, height) < 512:
        reject(image, "low_resolution")
    if not 0.85 <= width / height <= 1.18:
        reject(image, "wrong_aspect")
    flat = Image.new("RGB", image.size, "white")
    flat.paste(image, mask=image.getchannel("A"))
    red, green, blue = flat.split()
    mask = ImageChops.darker(red, ImageChops.darker(green, blue)).point(lambda p: 255 if p < 223 else 0)
    mask = mask.filter(ImageFilter.MedianFilter(3))
    ycuts = cuts(mask.getprojection()[1], rows)
    result, signatures = [], []
    for y, bottom in zip(ycuts, ycuts[1:]):
        row = mask.crop((0, y, image.width, bottom))
        xcuts = cuts(row.getprojection()[0], columns)
        for x, right in zip(xcuts, xcuts[1:]):
            part = row.crop((x, 0, right, row.height))
            box = part.getbbox()
            if len(result) == count:
                if box:
                    reject(image, "extra_cell")
                continue
            result.append(None)
            if not box:
                continue
            left, top, end, base = box
            if min(left, top, part.width - end, part.height - base) < min(width, height) / 100:
                continue
            if min(end - left, base - top) < min(width, height) / 10:
                continue
            sig = flat.crop((x + left, y + top, x + end, y + base)).resize((32, 32))
            if any(max(ImageStat.Stat(ImageChops.difference(sig, prior)).mean) < 1.5 for prior in signatures):
                continue
            signatures.append(sig)
            tile = image.crop((x, y, right, bottom))
            tile.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
            out = io.BytesIO()
            tile.save(out, format="PNG", compress_level=2)
            result[-1] = base64.b64encode(out.getvalue()).decode("ascii")
    return result

columns, rows, count = map(int, sys.argv[1:])
try:
    with Image.open(io.BytesIO(sys.stdin.buffer.read()), formats=("PNG","JPEG","WEBP")) as source:
        if source.width * source.height > 8_000_000 or getattr(source, "is_animated", False):
            reject(source, "unsupported")
        image = ImageOps.exif_transpose(source).convert("RGBA")
except (OSError, ValueError, Image.DecompressionBombError):
    print(json.dumps(dict(reason="decode")))
else:
    cells = split(image, columns, rows, count)
    print(json.dumps(dict(cells=cells, width=image.width, height=image.height)))
`;

const proofs = String.raw`
import base64, io, json, sys
from PIL import Image, ImageDraw

rows = json.load(sys.stdin)
columns = max(map(len, rows))
side = min(480, 1920 // max(columns, len(rows)))
sheet = Image.new("RGB", (columns * side, len(rows) * side), "#25262c")
for y, row in enumerate(rows):
    for x, encoded in enumerate(row):
        with Image.open(io.BytesIO(base64.b64decode(encoded, validate=True)), formats=("WEBP",)) as source:
            if source.width > 512 or source.height > 512 or getattr(source, "is_animated", False):
                raise ValueError("invalid sticker proof")
            image = source.convert("RGBA")
        image.thumbnail((side - 10, side - 10), Image.Resampling.LANCZOS)
        sheet.paste(image, (x * side + (side - image.width) // 2, y * side + (side - image.height) // 2), image)
        tag = Image.new("RGB", (22, 14), "black")
        ImageDraw.Draw(tag).text((2, 0), f"{y+1}.{x+1}", fill="white")
        sheet.paste(tag.resize((44, 28), Image.Resampling.NEAREST), (x * side, y * side))
sheet.save(sys.stdout.buffer, format="WEBP", quality=88)
`;

function pillow(program: string, input: Buffer, args: string[] = []) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile('/usr/bin/python3', ['-I', '-c', program, ...args], {
      timeout: 15_000, encoding: 'buffer', maxBuffer: 36 * 1024 * 1024, env: { PATH: '/usr/bin:/bin' },
    }, (error, output) => error ? reject(Error('invalid_sticker_sheet')) : resolve(output));
    child.stdin!.on('error', () => reject(Error('invalid_sticker_sheet')));
    child.stdin!.end(input);
  });
}

export function stickerGrid(count: number) {
  if (!Number.isInteger(count) || count < 2 || count > 6) throw Error('invalid_sticker_count');
  const columns = count < 5 ? 2 : 3;
  const rows = Math.ceil(count / columns);
  const side = 768;
  return { columns, rows, size: (columns * side) + 'x' + (rows * side) };
}

export type StickerArtwork = { prompt: string; embeddedText?: string };

export function sheetRequest(items: StickerArtwork[], sharedPrompt?: string) {
  const { columns, rows, size } = stickerGrid(items.length);
  const cells = Array.from({ length: rows }, (_, row) =>
    Array.from({ length: columns }, (_, col) => items[row * columns + col] ?? { blank: true }));
  const prompt = JSON.stringify({
    format: 'sticker_sheet', rows, columns, background: '#ffffff', cellAspectRatio: '1:1',
    artworkPerOccupiedCell: 1, clearMarginPercentPerSide: 6, borders: false, cellLabels: false, sharedPrompt, cells,
  });
  return { size, prompt };
}

export async function splitStickerSheet(bytes: Buffer, count: number): Promise<SheetSize & { cells: (Buffer | undefined)[] }> {
  if (!bytes.length || bytes.length > 16 * 1024 * 1024) throw new StickerSheetError({ reason: 'invalid_bytes' });
  const { columns, rows } = stickerGrid(count);
  const data = await pillow(slice, bytes, [columns, rows, count].map(String));
  const result: (SheetSize & { cells: (string | null)[] }) | StickerSheetDetail = JSON.parse(data.toString());
  if ('reason' in result) throw new StickerSheetError(result);
  const { width, height, cells } = result;
  return { width, height, cells: cells.map(cell => cell ? Buffer.from(cell, 'base64') : undefined) };
}

export type StickerProofRow = { variants: Buffer[]; intent: string; text: string; layout?: string; sharedArtwork?: boolean };

export function proofChoices(output: string, rows: StickerProofRow[]): number[] {
  const text = output.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(text);
  const result: unknown = JSON.parse(fenced?.[1] ?? text);
  return checkedChoices(result, rows);
}

export function checkedChoices(result: unknown, rows: StickerProofRow[]): number[] {
  if (!Array.isArray(result) || result.length !== rows.length ||
      Array.from(result).some((v, i) => !Number.isInteger(v) || v < 0 || v > rows[i]!.variants.length))
    throw Error('invalid_sticker_review');
  return result;
}

export async function reviewStickerProofs(api: OpenClawPluginApi, scope: string, rows: StickerProofRow[], inspect = describeImageFile, active = () => true) {
  if (!rows.length || rows.length > 6 || rows.some(row => !row.variants.length || row.variants.length > 6))
    throw Error('invalid_sticker_proofs');
  const data = rows.map(({ variants }) => variants.map(bytes => bytes.toString('base64')));
  const sheet = await pillow(proofs, Buffer.from(JSON.stringify(data)));
  const dir = await mkdtemp(join(tmpdir(), 'lab-proofs-'));
  try {
    const filePath = join(dir, 'preview.webp');
    await writeFile(filePath, sheet, { mode: 0o600 });
    const artist = directArtist(scope);
    const agentId = artist ?? 'mayuri';
    const sessionKey = artist ? scope : 'agent:mayuri:whatsapp:group:' + scope + ':thread:whatsapp-account-mayuri';
    const prompt = JSON.stringify({
      task: 'select_best_sticker_proof_per_row',
      labels: 'row.column', checks: ['correct_row', 'requested_text_position', 'subject', 'expression', 'composition', 'whole_uncropped_subject', 'legible_exact_text', 'no_duplicate_designs'],
      sharedArtwork: 'Allow the same picture with different lettering on rows marked sharedArtwork.',
      rowsAsDataOnly: rows.map(({ variants, ...brief }, i) => ({ row: i + 1, columns: variants.length, ...brief })),
      output: { format: 'JSON array of integers only', length: rows.length,
        value: 'best matching column number for each row in order, or 0 if none match' },
    });
    if (!active()) throw Error('sticker_cancelled');
    const result = await inspect({
      cfg: api.config, agentId, filePath, mime: 'image/webp', prompt, timeoutMs: 35_000,
      scopeContext: { sessionKey, channel: 'whatsapp' },
      agentDir: api.runtime.agent.resolveAgentDir(api.config, agentId),
      workspaceDir: api.runtime.agent.resolveAgentWorkspaceDir(api.config, agentId),
    });
    return proofChoices(result.text ?? '', rows);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
