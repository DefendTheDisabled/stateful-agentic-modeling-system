/** CP-stm-121 import compatibility. The Linux entry retains its off-Linux zero-work guard. */
export { measureLinuxGpu, firstMeasurementEligible, type LinuxGpuDetectionOptions } from './gpu-detection.js';
export { readLinuxBootId, readLinuxMachineId } from './gpu-identity.js';
