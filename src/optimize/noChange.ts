// Pure: did a transform leave the document exactly as it was? Then there is no copy worth verifying or offering.
import type { PropertyCounts, TransformReport } from './transform/types';

export const NOTHING_FOUND_REASON = 'Nothing unused or duplicated was found';

const COUNT_KEYS: ReadonlyArray<keyof PropertyCounts> = ['nodes', 'meshes', 'primitives', 'materials', 'textures', 'accessors', 'animations'];

/** True iff no image was resized, every property count is unchanged and the output is no smaller than the input. */
export function isNoChange(report: TransformReport): boolean {
  if (report.resizedImages.length !== 0) return false;
  if (report.compression) return false;
  if (report.placement) return false;
  if (report.uvEdited && report.uvEdited.length > 0) return false;
  if (report.simplified && report.simplified.parts.length > 0) return false;
  if (!COUNT_KEYS.every((key) => report.before[key] === report.after[key])) return false;
  return report.outputBytes >= report.inputBytes;
}
