/**
 * Bàn giao quyền điều khiển nhân vật từ tương tác đẩy/kéo sang chuỗi di chuyển (gói A1, phiếu 02-12-2026).
 *
 * Tương tác điều khiển gốc/hướng/chân/tay trong [start, controlEnd): hết lực ở start + durationFrames, rồi
 * INTERACTION_SETTLE_FRAMES frame nhả tay và đặt chân về thế đứng nghỉ. Từ controlEnd, chuỗi locomotion (walks/turns/
 * jumps) tiếp tục từ `handover` = vị trí/hướng THẬT mà mô phỏng để lại (dữ liệu tường minh: compiler ghi, validator
 * đối chiếu với mô phỏng — không vòng phụ thuộc chuỗi di chuyển ↔ mô phỏng). Module lá, không import engine.
 */
export const INTERACTION_SETTLE_FRAMES = 12;

export interface HandoverSpec {
  type: string;
  character?: string;
  target?: string;
  start?: number;
  durationFrames?: number;
  handover?: { frame?: number; x: number; facing: 'left' | 'right' };
}

/** Frame tương tác trả quyền điều khiển (đẩy/kéo): hết lực + nhả tay, không vượt độ dài phim. */
export function pushControlEnd(spec: { start: number; durationFrames: number }, durationFrames: number): number {
  return Math.min(durationFrames, spec.start + spec.durationFrames + INTERACTION_SETTLE_FRAMES);
}

/** Các mốc bàn giao của một nhân vật (đẩy/kéo hoặc phản ứng va chạm brace/recover có `handover`), theo thời gian. */
export function handoverEvents(interactions: readonly HandoverSpec[] | undefined, characterId: string, durationFrames: number): { start: number; x: number; sign: 1 | -1 }[] {
  const out: { start: number; x: number; sign: 1 | -1 }[] = [];
  for (const it of interactions ?? []) {
    if (!it.handover) continue;
    if ((it.type === 'push' || it.type === 'pull') && it.character === characterId) {
      out.push({
        start: pushControlEnd({ start: it.start!, durationFrames: it.durationFrames! }, durationFrames),
        x: it.handover.x,
        sign: it.handover.facing === 'right' ? 1 : -1,
      });
    } else if (it.type === 'impact' && it.target === characterId && it.handover.frame !== undefined) {
      out.push({
        start: Math.min(durationFrames, it.handover.frame),
        x: it.handover.x,
        sign: it.handover.facing === 'right' ? 1 : -1,
      });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}
