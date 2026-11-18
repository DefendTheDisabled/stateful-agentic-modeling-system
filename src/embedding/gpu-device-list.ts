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

export interface VulkanListedDevice { readonly backend: 'Vulkan'; readonly index: number; readonly name: string;
  readonly vendor: string | null; readonly deviceType: 'integrated' | null; readonly totalMiB: number }
/** The writer requires explicit uma metadata. Native timing may use bare server listing rows:
 * it is not policy, and its selected index/name, memory and full-offload guards already run. */
export function vulkanListedDevices(text: string, metadataRequired = true): readonly VulkanListedDevice[] | null {
  const metadata = new Map<number, { name: string; vendor: string; integrated: boolean }>();
  const devices: VulkanListedDevice[] = [], seen = new Set<number>();
  const bounded = (s: string) => !!s && s.length <= 256 && !/[\x00-\x1f\x7f]/.test(s);
  for (const line of text.split(/\r?\n/)) {
    if (!/ggml_vulkan:[ \t]*\d+[ \t]*=/.test(line)) continue;
    const m = /ggml_vulkan:[ \t]*(\d+)[ \t]*=[ \t]*(.*) \(([^()]*)\)[ \t]*\|[ \t]*uma:[ \t]*([01])[ \t]*(?:\||$)/.exec(line);
    if (!m) return null;
    const index = Number(m[1]), name = m[2]!.trim(), vendor = m[3]!.trim();
    if (!Number.isSafeInteger(index) || index < 0 || !bounded(name) || !bounded(vendor) || metadata.has(index) || metadata.size >= 32) return null;
    metadata.set(index, { name, vendor, integrated: m[4] === '1' });
  }
  for (const line of text.split(/\r?\n/)) {
    if (!/^[ \t]*(?:-[ \t]*)?Vulkan\d+[ \t]*:/.test(line)) continue;
    const m = /^[ \t]*(?:-[ \t]*)?Vulkan(\d+)[ \t]*:[ \t]*(.*?)\s*\((\d+) MiB,[ \t]*(\d+) MiB free\)[ \t]*$/.exec(line);
    if (!m) return null;
    const index = Number(m[1]), name = m[2]!.trim(), totalMiB = Number(m[3]), free = Number(m[4]), meta = metadata.get(index);
    if (!Number.isSafeInteger(index) || index < 0 || !bounded(name) || !Number.isSafeInteger(totalMiB) || totalMiB <= 0
      || !Number.isSafeInteger(free) || free < 0 || free > totalMiB || seen.has(index) || devices.length >= 32
      || (metadataRequired && !meta) || (meta && meta.name !== name)) return null;
    seen.add(index); devices.push(Object.freeze({ backend: 'Vulkan', index, name, vendor: meta?.vendor ?? null,
      deviceType: meta?.integrated ? 'integrated' : null, totalMiB }));
  }
  // b11811 ggml_vk_instance_init explicitly prints this after successful enumeration finds no usable
  // device (ggml-vulkan.cpp:5308-5311,5424-5426). A header alone also occurs when the backend DLL or
  // Vulkan initialization failed: ggml-backend-reg.cpp silently skips failed loads in release builds.
  // Unknown capability must not overwrite a prior success or become the policy's processor endpoint.
  const knownEmpty = /^[ \t]*ggml_vulkan:[ \t]*No devices found\.[ \t]*\r?$/m.test(text)
    && /^[ \t]*Available devices:[ \t]*\r?$/m.test(text);
  if (metadataRequired && (metadata.size !== devices.length || !devices.length && !knownEmpty)) return null;
  return Object.freeze(devices);
}
