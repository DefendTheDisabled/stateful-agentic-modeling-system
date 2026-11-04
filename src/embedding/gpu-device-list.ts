/** Bounded callers supply model-free --list-devices output. CUDA metadata is needed by timing/launch identity. */
export interface CudaListedDevice { readonly backend: 'CUDA'; readonly index: number; readonly name: string;
  readonly vendor: 'NVIDIA'; readonly deviceType: null; readonly totalMiB: number }
export function cudaListedDevices(text: string): readonly CudaListedDevice[] | null {
  const devices: CudaListedDevice[] = [], seen = new Set<number>();
  for (const line of text.split(/\r?\n/)) {
    if (!/^[ \t]*(?:-[ \t]*)?CUDA\d+[ \t]*:/.test(line)) continue;
    const match = /^[ \t]*(?:-[ \t]*)?CUDA(\d+)[ \t]*:[ \t]*(.*?)\s*\((\d+) MiB,[ \t]*(\d+) MiB free\)[ \t]*$/.exec(line);
    if (!match) return null;
    const index = Number(match[1]), name = match[2]!.trim(), totalMiB = Number(match[3]), free = Number(match[4]);
    if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(totalMiB) || totalMiB <= 0
      || !Number.isSafeInteger(free) || free < 0 || free > totalMiB || !name || name.length > 256
      || /[\x00-\x1f\x7f]/.test(name) || seen.has(index) || devices.length >= 32) return null;
    seen.add(index); devices.push(Object.freeze({ backend: 'CUDA', index, name, vendor: 'NVIDIA', deviceType: null, totalMiB }));
  }
  return Object.freeze(devices);
}
