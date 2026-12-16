import { describe, expect, it } from "vitest";

import { physicalGpuCount } from "../src/infrastructure/gpu-inventory.js";

// NVIDIA GPU time-slicing advertises each card as several
// nvidia.com/gpu units; deploy sizing and the GPU profile list must count
// cards, or a 1-GPU node looks like 3 and a deploy asks for every slot.
describe("physicalGpuCount", () => {
  it("uses GFD's physical count on a time-sliced node (AWS: 1 A10G as 3 slots)", () => {
    expect(physicalGpuCount({ "nvidia.com/gpu.count": "1", "nvidia.com/gpu.replicas": "1" }, 3)).toBe(1);
  });

  it("divides by GFD's replicas when the count label is missing (GPU Operator time-slicing)", () => {
    expect(physicalGpuCount({ "nvidia.com/gpu.replicas": "3" }, 6)).toBe(2);
  });

  it("falls back to capacity when nothing says the GPU is shared", () => {
    expect(physicalGpuCount({}, 4)).toBe(4);
    expect(physicalGpuCount({ "nvidia.com/gpu.count": "garbage" }, 2)).toBe(2);
  });
});
