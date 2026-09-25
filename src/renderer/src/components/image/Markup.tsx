import { useEffect, useRef, type CSSProperties, type PointerEvent } from 'react';
import { cn } from '@/lib/utils';

/** Marks the user draws on a picture to show the model where to change it. Kept in the picture's own pixels. */
export type MarkTool = 'brush' | 'circle' | 'arrow' | 'box';

export interface Mark {
  tool: MarkTool;
  color: string;
  points: Array<[number, number]>;
}

export const MARK_COLORS = [
  { value: '#ff2d2d', name: 'red' },
  { value: '#ffd400', name: 'yellow' },
  { value: '#1e90ff', name: 'blue' },
  { value: '#22c55e', name: 'green' },
];

const lineWidth = (width: number, height: number) => Math.max(4, Math.round(Math.max(width, height) / 160));

export function drawMarks(ctx: CanvasRenderingContext2D, marks: Mark[], width: number, height: number): void {
  const w = lineWidth(width, height);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const mark of marks) {
    const pts = mark.points;
    if (pts.length === 0) continue;
    ctx.strokeStyle = mark.color;
    ctx.fillStyle = mark.color;
    ctx.lineWidth = w;
    ctx.beginPath();
    const [x0, y0] = pts[0];
    const [x1, y1] = pts[pts.length - 1];
    if (mark.tool === 'brush') {
      ctx.moveTo(x0, y0);
      for (const [x, y] of pts.slice(1)) ctx.lineTo(x, y);
      if (pts.length === 1) ctx.lineTo(x0 + 0.1, y0);
      ctx.stroke();
    } else if (mark.tool === 'circle') {
      ctx.ellipse((x0 + x1) / 2, (y0 + y1) / 2, Math.max(1, Math.abs(x1 - x0) / 2), Math.max(1, Math.abs(y1 - y0) / 2), 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (mark.tool === 'box') {
      ctx.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    } else {
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
      const angle = Math.atan2(y1 - y0, x1 - x0);
      const head = w * 4;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x1 - head * Math.cos(angle - Math.PI / 7), y1 - head * Math.sin(angle - Math.PI / 7));
      ctx.lineTo(x1 - head * Math.cos(angle + Math.PI / 7), y1 - head * Math.sin(angle + Math.PI / 7));
      ctx.closePath();
      ctx.fill();
    }
  }
}

/** The picture with the marks drawn on it, as a PNG data URL at the picture's own size. */
export async function compositeMarked(src: string, width: number, height: number, marks: Mark[]): Promise<string> {
  const img = new Image();
  img.src = src;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(img, 0, 0, width, height);
  drawMarks(ctx, marks, width, height);
  return canvas.toDataURL('image/png');
}

/** A picture with a drawing layer over it; with no tool the layer lets clicks through. */
export function MarkupCanvas({
  src,
  width,
  height,
  marks,
  onChange,
  tool,
  color,
  className,
  style,
}: {
  src: string;
  width: number;
  height: number;
  marks: Mark[];
  onChange: (marks: Mark[]) => void;
  tool: MarkTool | null;
  color: string;
  className?: string;
  style?: CSSProperties;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef<Mark | null>(null);

  const redraw = (extra?: Mark | null) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    drawMarks(ctx, extra ? [...marks, extra] : marks, width, height);
  };

  useEffect(() => redraw(drawing.current), [marks, width, height]); // eslint-disable-line react-hooks/exhaustive-deps

  const point = (event: PointerEvent<HTMLCanvasElement>): [number, number] => {
    const rect = event.currentTarget.getBoundingClientRect();
    return [((event.clientX - rect.left) / rect.width) * width, ((event.clientY - rect.top) / rect.height) * height];
  };

  return (
    <div className={cn('relative', className)} style={style}>
      <img src={src} alt="" draggable={false} className="absolute inset-0 size-full rounded-md object-contain select-none" />
      <canvas
        ref={canvasRef}
        width={width}
        height={height}
        data-testid="image-markup"
        className={cn('absolute inset-0 size-full', tool ? 'cursor-crosshair' : 'pointer-events-none')}
        onPointerDown={(event) => {
          if (!tool || event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          const p = point(event);
          drawing.current = { tool, color, points: [p, p] };
          redraw(drawing.current);
        }}
        onPointerMove={(event) => {
          const mark = drawing.current;
          if (!mark) return;
          const p = point(event);
          if (mark.tool === 'brush') mark.points.push(p);
          else mark.points = [mark.points[0], p];
          redraw(mark);
        }}
        onPointerUp={() => {
          const mark = drawing.current;
          drawing.current = null;
          if (!mark) return;
          const [a, b] = [mark.points[0], mark.points[mark.points.length - 1]];
          const tiny = mark.tool !== 'brush' && Math.hypot(b[0] - a[0], b[1] - a[1]) < 4;
          if (!tiny) onChange([...marks, mark]);
          else redraw(null);
        }}
      />
    </div>
  );
}
