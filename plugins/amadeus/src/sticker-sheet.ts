import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { describeImageFile } from 'openclaw/plugin-sdk/media-understanding-runtime';
import { MAX_ART_PROMPT, stickerLimit, type ReferenceMode } from './mayuri-art.js';
import { directArtist } from './drawing-theater.js';

type SheetSize = { width: number; height: number };
type RejectedCells = { rejectedBy?: Partial<Record<'empty' | 'edge' | 'small' | 'duplicate', number>> };
export type StickerSheetDetail =
  | { reason: 'invalid_bytes' | 'decode' | 'splitter' }
  | (SheetSize & { reason: 'low_resolution' | 'wrong_aspect' | 'extra_cell' | 'ambiguous_grid' | 'unsupported' })
  | (SheetSize & { reason: 'cell_count'; count: number })
  | (SheetSize & RejectedCells & { reason: 'damaged_cells'; count: number; rejected: number });

export class StickerSheetError extends Error {
  constructor(readonly detail: StickerSheetDetail) {
    super('invalid_sticker_sheet');
  }
}

const slice = String.raw`
import base64, io, json, math, re, sys
from collections import Counter
from PIL import Image, ImageChops, ImageOps, ImageStat, ImageDraw, ImageFilter

def reject(image, reason):
    print(json.dumps(dict(reason=reason, width=image.width, height=image.height)))
    raise SystemExit

def ink_with_perimeter_neighbor(mask):
    radius = 3
    offsets = range(-radius, radius + 1)
    neighbors = Image.new("L", mask.size)
    for x in offsets:
        for y in offsets:
            if max(abs(x), abs(y)) != radius:
                continue
            shifted = mask.crop((x, y, mask.width + x, mask.height + y))
            neighbors = ImageChops.lighter(neighbors, shifted)
    return ImageChops.darker(mask, neighbors)

def coverage(strip, axis):
    size = (strip.width, 1) if axis == 0 else (1, strip.height)
    density = strip.resize(size, Image.Resampling.BOX).tobytes()
    return bytes(map(max, strip.getprojection()[axis], density))

def narrow_bridge(band, center, margin):
    before = band[:center].rsplit(b"\x00", 1)[-1]
    after = band[center:].split(b"\x00", 1)[0]
    if min(len(before), len(after)) < 2 * margin:
        return False
    return min(max(before), max(after)) > 4 * max(before[-1], after[0])

def gutter(projection, center, size):
    radius = round(size / 3)
    margin = math.ceil(size / 100)
    best, limits = 0, (center, center)
    start = center - radius
    band = projection[start:center + radius]
    if narrow_bridge(band, radius, margin):
        return limits
    for gap in re.finditer(b"\x00+", band):
        width = gap.end() - gap.start()
        if width < 2 * math.ceil(size / 128):
            continue
        left, right = start + gap.start(), start + gap.end()
        inset = min(margin, width // 2)
        distance = max(left + inset - center, center - right + inset, 0)
        score = min(width, size / 8) / (size / 10 + distance)
        if score > best:
            best, limits = score, (left + inset, right - inset)
    return limits

def cuts(projections, count):
    length = len(projections[0])
    size = length / count
    lines = [[0] for _ in projections]
    for i in range(1, count):
        center = round(i * size)
        gaps = [gutter(axis, center, size) for axis in projections]
        shared = max(a for a, b in gaps), min(b for a, b in gaps)
        if shared[0] <= shared[1]:
            gaps = [shared] * len(gaps)
        for line, (left, right) in zip(lines, gaps):
            line.append(center if left <= center <= right else (left + right) // 2)
    return [line + [length] for line in lines]

def shared_spans(boundaries):
    lines = list(zip(*boundaries))
    return [(max(a), min(b)) for a, b in zip(lines, lines[1:])]

def left_ownership(mask, x, y, bottom, pad):
    band = mask.crop((x - pad, y, x + pad, bottom))
    if not band.crop((pad - 1, 0, pad + 1, band.height)).getbbox():
        return None
    band = band.filter(ImageFilter.MaxFilter(5))
    band.paste(255, (0, 0, 1, band.height))
    band.paste(255, (band.width - 1, 0, band.width, band.height))
    ImageDraw.floodfill(band, (0, 0), 1)
    if band.getpixel((band.width - 1, 0)) == 1:
        return None
    ImageDraw.floodfill(band, (band.width - 1, 0), 2)
    if band.getextrema()[1] == 255:
        return None
    pixels = band.tobytes()
    rows = [pixels[i:i+band.width] for i in range(0, len(pixels), band.width)]
    side = bytearray()
    for y in range(band.height):
        nearby = rows[max(0, y - pad // 2):y + pad // 2 + 1]
        left = max(row.rfind(b"\x01") for row in nearby)
        right = min(row.find(b"\x02") for row in nearby)
        if left >= right:
            return None
        stop = (left + right + 1) // 2
        side.extend(b"\xff" * stop + b"\x00" * (band.width - stop))
    return Image.frombytes("L", band.size, bytes(side))

def grid(mask, columns, rows):
    def column_cuts(spans):
        return cuts([coverage(mask.crop((0, y, mask.width, end)), 0) for y, end in spans], columns)

    step = mask.height / rows
    xs = column_cuts((round((i + 1/3) * step), round((i + 2/3) * step)) for i in range(rows))
    ys = cuts([coverage(mask.crop((x, 0, end, mask.height)), 1) for x, end in shared_spans(xs)], rows)
    pad = min(24, round(mask.width / columns / 24))
    for i, row in enumerate(column_cuts(shared_spans(ys))):
        edges = [None]
        for j, x in enumerate(row[1:-1]):
            top, bottom = ys[j][i:i+2]
            same = [top, bottom] == ys[j+1][i:i+2]
            edge = None
            if same and mask.crop((x - 1, top, x + 1, bottom)).getbbox():
                for candidate in (x, x - pad // 2, x + pad // 2):
                    edge = left_ownership(mask, candidate, top, bottom, pad)
                    if edge:
                        row[j+1] = candidate
                        break
            edges.append(edge)
        edges.append(None)
        for j, (x, right) in enumerate(zip(row, row[1:])):
            left_edge, right_edge = edges[j:j+2]
            if left_edge:
                x -= pad
            if right_edge:
                right += pad
            yield (x, ys[j][i], right, ys[j][i + 1]), left_edge, right_edge

def foreground(image):
    flat = Image.new("RGB", image.size, "white")
    flat.paste(image, mask=image.getchannel("A"))
    red, green, blue = flat.split()
    ink = ImageChops.darker(red, ImageChops.darker(green, blue)).point(lambda p: 255 if p < 223 else 0)
    return flat, ink

def duplicate(paper, signatures):
    sig = paper.resize((32, 32))
    if any(max(ImageStat.Stat(ImageChops.difference(sig, prior)).mean) < 1.5 for prior in signatures):
        return True
    signatures.append(sig)
    return False

def encode(tile):
    tile.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    tile.save(out, format="PNG", compress_level=2)
    return base64.b64encode(out.getvalue()).decode("ascii")

def ink_components(mask):
    parents, runs, previous = [], [], []

    def root(i):
        while parents[i] != i:
            parents[i] = parents[parents[i]]
            i = parents[i]
        return i

    pixels = mask.tobytes()
    for y in range(mask.height):
        row, j = [], 0
        for match in re.finditer(b"\xff+", pixels[y*mask.width:(y+1)*mask.width]):
            left, end = match.span()
            i = len(runs)
            if i >= 65536:
                return []
            runs.append((y, left, end))
            parents.append(i)
            row.append((left, end, i))
            while j < len(previous) and previous[j][1] < left:
                j += 1
            k = j
            while k < len(previous) and previous[k][0] <= end:
                parents[root(previous[k][2])] = i
                k += 1
        previous = row
    groups = {}
    for i, run in enumerate(runs):
        groups.setdefault(root(i), []).append(run)
    return groups.values()

def contour_cells(image, columns, rows, count, accepted=None):
    width, height = image.width / columns, image.height / rows
    min_side = 384 if rows >= 3 else 480
    min_span = 168 if rows >= 3 else 224
    min_box = 192 if rows >= 3 else 256
    if width * height < min_side ** 2 or max(width, height) > 1.6 * min(width, height):
        return
    flat, ink = foreground(image)
    parts = []
    for runs in ink_components(ink):
        size = sum(b-a for y, a, b in runs)
        if size < 12:
            continue
        x = sum((a+b)*(b-a) for y, a, b in runs) / (2 * size)
        y = sum((y+0.5)*(b-a) for y, a, b in runs) / size
        parts.append((size, x, y, runs))
    parts.sort(key=lambda part: -part[0])
    if len(parts) < count or parts[count-1][0] < 8000:
        return
    if len(parts) > count and parts[count][0] * 4 >= parts[count-1][0]:
        return
    centers = [None] * count
    for _, x, y, runs in parts[:count]:
        col, row = int(x / width), int(y / height)
        index = row * columns + col
        if index >= count or centers[index] or abs(x/width-col-0.5) > 0.25 or abs(y/height-row-0.5) > 0.25:
            return
        span = max(b for _, _, b in runs) - min(a for _, a, _ in runs)
        if min(runs[-1][0] - runs[0][0] + 1, span) < min_span:
            return
        centers[index] = (x, y)
    spans = [{} for _ in centers]
    for _, x, y, runs in parts:
        (dist, owner), (next_dist, _) = sorted((math.hypot(x-cx, y-cy), j) for j, (cx, cy) in enumerate(centers))[:2]
        if next_dist - dist < 4 or int(y/height)*columns + int(x/width) >= count:
            return
        lines = spans[owner]
        for line, a, b in runs:
            left, right = lines.get(line, (a, b))
            lines[line] = min(left, a), max(right, b)
    labels = Image.new("L", image.size)
    draw = ImageDraw.Draw(labels)
    area = 0
    for index, lines in enumerate(spans, 1):
        for y, (a, b) in lines.items():
            draw.line((a, y, b-1, y), fill=index)
            area += b-a
    if area != image.width * image.height - labels.histogram()[0]:
        return
    boxes = []
    for i in range(1, count + 1):
        box = labels.point(lambda p: 255 if p == i else 0).getbbox()
        x, y, right, bottom = box
        if min(x, y, image.width-right, image.height-bottom) < 4:
            return
        if min(right-x, bottom-y) < min_box or right-x > 1.2*width or bottom-y > 1.2*height:
            return
        boxes.append(box)
    halo = 16
    for _ in range(halo):
        labels.paste(labels.filter(ImageFilter.MaxFilter(3)), mask=labels.point(lambda p: 0 if p else 255))
    alpha = image.getchannel("A")
    if alpha.histogram()[0] > image.width * image.height / 100:
        visible = alpha.point(lambda p: 255 if p >= 64 else 0)
    else:
        r, g, b = flat.split()
        visible = ImageChops.darker(r, ImageChops.darker(g, b)).point(lambda p: 255 if p < 248 else 0)
    if ImageChops.subtract(visible, labels.point(lambda p: 255 if p else 0)).getbbox():
        return
    if accepted:
        prior = Image.new("L", image.size)
        for i, (rect, dust, _) in accepted.items():
            prior.paste(i, rect, ImageOps.invert(dust))
        assigned = labels.point(lambda p: p if p in accepted else 0)
        if ImageChops.darker(visible, ImageChops.difference(prior, assigned)).getbbox():
            return
    result, signatures = [], []
    for i, box in enumerate(boxes, 1):
        x, y, end, base = box
        rect = max(0, x-halo), max(0, y-halo), min(image.width, end+halo), min(image.height, base+halo)
        tile = image.crop(rect)
        omit = labels.crop(rect).point(lambda p: 0 if p == i else 255)
        tile.paste(0 if tile.getchannel("A").getextrema()[0] < 255 else "white", mask=omit)
        paper = flat.crop(box)
        paper.paste("white", mask=labels.crop(box).point(lambda p: 0 if p == i else 255))
        if duplicate(paper, signatures):
            return
        result.append(accepted[i][2] if accepted and i in accepted else encode(tile))
    return result

def split(image, columns, rows, count):
    width, height = image.width / columns, image.height / rows
    short, long = sorted((width, height))
    min_side = 384 if rows >= 3 else 512
    if width * height < min_side ** 2 or 3 * long > 4 * short:
        recovered = contour_cells(image, columns, rows, count)
        if recovered:
            return recovered, {}
        reject(image, "low_resolution" if width * height < min_side ** 2 else "wrong_aspect")
    min_art = short / 10 if short >= min_side and 0.85 <= width / height <= 1.18 else 256
    flat, ink = foreground(image)
    mask = ink_with_perimeter_neighbor(ink)
    remaining = mask.copy()
    result, signatures, rejected = [], [], Counter()
    accepted = {}
    for rect, left_edge, right_edge in grid(mask, columns, rows):
        part = mask.crop(rect)
        omit = Image.new("L", part.size)
        if left_edge:
            omit.paste(left_edge, (0, 0))
        if right_edge:
            omit.paste(ImageOps.invert(right_edge), (part.width - right_edge.width, 0))
        part.paste(0, mask=omit)
        if ImageChops.subtract(part, remaining.crop(rect)).getbbox():
            reject(image, "ambiguous_grid")
        remaining.paste(0, rect, part)
        box = part.getbbox()
        if len(result) == count:
            if box:
                reject(image, "extra_cell")
            continue
        result.append(None)
        if not box:
            rejected["empty"] += 1
            continue
        left, top, end, base = box
        if min(left, top, part.width - end, part.height - base) < min(width, height) / 128:
            rejected["edge"] += 1
            continue
        if min(end - left, base - top) < min_art:
            rejected["small"] += 1
            continue
        paper = flat.crop(rect)
        paper.paste("white", mask=omit)
        if duplicate(paper.crop(box), signatures):
            rejected["duplicate"] += 1
            continue
        tile = image.crop(rect)
        dust = ink.crop(rect)
        dust.paste(0, box)
        dust = ImageChops.lighter(dust, omit)
        if dust.getbbox():
            background = 0 if tile.getchannel("A").getextrema()[0] < 255 else "white"
            tile.paste(background, mask=dust)
        result[-1] = encode(tile)
        accepted[len(result)] = (rect, dust, result[-1])
    if remaining.getbbox():
        reject(image, "ambiguous_grid")
    if set(rejected) == {"edge"}:
        recovered = contour_cells(image, columns, rows, count, accepted)
        if recovered:
            return recovered, {}
    return result, rejected

columns, rows, count = map(int, sys.argv[1:])
try:
    with Image.open(io.BytesIO(sys.stdin.buffer.read()), formats=("PNG","JPEG","WEBP")) as source:
        if source.width * source.height > 8_000_000 or getattr(source, "is_animated", False):
            reject(source, "unsupported")
        image = ImageOps.exif_transpose(source).convert("RGBA")
except (OSError, ValueError, Image.DecompressionBombError):
    print(json.dumps(dict(reason="decode")))
else:
    cells, rejected = split(image, columns, rows, count)
    print(json.dumps(dict(cells=cells, rejectedBy=rejected, width=image.width, height=image.height)))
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
  if (!Number.isInteger(count) || count < 2 || count > stickerLimit(false)) throw Error('invalid_sticker_count');
  const columns = count < 5 ? 2 : 3;
  const rows = Math.ceil(count / columns);
  const side = 768;
  return { columns, rows, size: (columns * side) + 'x' + (rows * side) };
}

export type StickerArtwork = { prompt: string };

export type SheetIssue = StickerSheetDetail['reason'] | 'edge' | 'small' | 'review';

export function sheetRequest(items: StickerArtwork[], sharedPrompt?: string, sheetLayout?: string, retry?: SheetIssue, referenceMode?: ReferenceMode) {
  const { columns, rows, size } = stickerGrid(items.length);
  const cells = Array.from({ length: rows }, (_, row) =>
    Array.from({ length: columns }, (_, col) => items[row * columns + col] ?? { blank: true }));
  const margin = retry === 'edge' ? 31 : retry === 'small' ? 16 : 24;
  const extent = 100 - 2 * margin;
  const body = {
    format: 'sticker_sheet', referenceMode: referenceMode === 'none' ? undefined : referenceMode,
    rows, columns, sheetLayout, renderText: false, background: '#ffffff', cellAspectRatio: '1:1',
    artworkPerOccupiedCell: 1, clearMarginPercentPerSide: margin,
    artworkMaxWidthPercentOfCell: extent, artworkMaxHeightPercentOfCell: extent,
    centeredInEachCell: true, clipArtwork: false, borders: false, cellLabels: false,
    previousSheetIssue: retry, sharedPrompt, cells,
  };
  const prompt = JSON.stringify(body);
  if (retry && prompt.length > MAX_ART_PROMPT) {
    return { size, prompt: JSON.stringify({ ...body, previousSheetIssue: undefined }) };
  }
  return { size, prompt };
}

export async function splitStickerSheet(bytes: Buffer, count: number): Promise<SheetSize & RejectedCells & { cells: (Buffer | undefined)[] }> {
  if (!bytes.length || bytes.length > 16 * 1024 * 1024) throw new StickerSheetError({ reason: 'invalid_bytes' });
  const { columns, rows } = stickerGrid(count);
  const data = await pillow(slice, bytes, [columns, rows, count].map(String));
  const result: (SheetSize & RejectedCells & { cells: (string | null)[] }) | StickerSheetDetail = JSON.parse(data.toString());
  if ('reason' in result) throw new StickerSheetError(result);
  const { cells, ...details } = result;
  return { ...details, cells: cells.map(cell => cell ? Buffer.from(cell, 'base64') : undefined) };
}

export type StickerProofRow = {
  variants: Buffer[]; intent: string; text: string; layout?: string;
  sharedArtwork?: boolean; preserveExistingText?: boolean;
};

const letteringIssues = ['text_unreadable', 'text_mismatch', 'text_position'] as const;
const artworkIssues = ['wrong_subject', 'wrong_expression', 'cropped', 'composition', 'duplicate', 'unexpected_text'] as const;
const rejectionReasons = [...letteringIssues, ...artworkIssues];
export type ProofReason = typeof rejectionReasons[number] | 'unspecified';
type ProofChoice = number | { column: 0; reason: typeof rejectionReasons[number] };

export function proofChoices(output: string, rows: StickerProofRow[]) {
  const text = output.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(text);
  const result: unknown = JSON.parse(fenced?.[1] ?? text);
  return checkedChoices(result, rows);
}

export function checkedChoices(result: unknown, rows: StickerProofRow[]): ProofChoice[] {
  if (!Array.isArray(result) || result.length !== rows.length) throw Error('invalid_sticker_review');
  return Array.from(result, (value, i) => {
    const structured = value && typeof value === 'object' && !Array.isArray(value);
    const numbered = structured && Object.hasOwn(value, 'row');
    if (numbered && value.row !== i + 1) throw Error('invalid_sticker_review');
    const fields = structured ? Object.keys(value).length - (numbered ? 1 : 0) : 1;
    const column = structured ? value.column : value;
    if (Number.isInteger(column) && column > 0 && column <= rows[i]!.variants.length && fields === 1) return column;
    if (value === 0) return 0;
    if (structured && column === 0 && fields === 2 && rejectionReasons.includes(value.reason))
      return { column: 0, reason: value.reason };
    throw Error('invalid_sticker_review');
  });
}

export async function reviewStickerProofs(api: OpenClawPluginApi, scope: string, rows: StickerProofRow[],
  inspect = describeImageFile, active = () => true, explain = false) {
  if (!rows.length || rows.length > stickerLimit(false) || rows.some(row => !row.variants.length || row.variants.length > 6))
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
      labels: 'row.column',
      checks: ['correct_row', 'requested_text_position', 'subject', 'expression', 'composition', 'whole_uncropped_subject',
        'legible_exact_text', 'exact_caption_count_per_sticker_when_specified', 'no_duplicate_designs'],
      allowSameCaptionAcrossRows: true,
      sharedArtwork: 'Allow the same picture with different lettering on rows marked sharedArtwork.',
      rowsAsDataOnly: rows.map(({ variants, ...brief }, i) => ({
        row: i + 1, columns: variants.length, ...brief,
        ...(!brief.preserveExistingText && { exactCaptionCount: brief.text.trim() ? 1 : 0 }),
      })),
      output: explain ? {
        format: 'JSON array only, one entry per row in order', length: rows.length,
        accept: 'Return the best one-based column number. Accept minor cosmetic flaws if intent, completeness, placement and exact readable text are intact.',
        reject: { column: 0, reason: 'Only if every column fails, choose one code. Prefer an artwork defect if both are present.' },
        letteringOnly: letteringIssues, artwork: artworkIssues,
      } : { format: 'JSON array of integers only', length: rows.length,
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
