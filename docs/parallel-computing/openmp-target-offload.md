---
title: "OpenMP target offload"
description: "How compilers transform `#pragma omp target` directives into outlined device kernels, runtime entry points, and explicit memory mapping transfers."
keywords:
  - openmp target offload
  - pragma omp target
  - map clause
  - target teams distribute parallel for
  - compiler outlining
  - host runtime entry points
  - device kernel generation
  - loop-carried dependence
  - openmp device execution model
  - memory mapping logic
  - host device data movement
  - target enter data
displayed_sidebar: parallelComputingSidebar
slug: /parallel-computing/openmp-target-offload
---

OpenMP target offload allows compilers to generate device kernels directly from annotated host code. Understanding host-device data mapping and compiler outlining mechanisms prevents subtle loop-dependence bugs and unexpected transfer overheads.

:::tip Read these first
- [/docs/parallel-computing/openmp-reduction-and-dependence](/docs/parallel-computing/openmp-reduction-and-dependence) — OpenMP regions, reductions, and loop-carried dependence.
- [/docs/parallel-computing/cuda-host-device-copy](/docs/parallel-computing/cuda-host-device-copy) — CUDA: host, device, and the copy.
:::

:::important What you should leave with
Verify that every variable accessed in a `#pragma omp target` region is explicitly mapped with correct directionality (`to`, `from`, `tofrom`) or correctly marked `is_device_ptr`, and ensure the enclosed loops are completely free of loop-carried dependencies.
:::

## Why you should care

Writing explicit kernel languages like CUDA or HIP requires maintaining separate toolchains, kernel files, and host launches. OpenMP directives offer a unified codebase, but they do not eliminate hardware boundaries. 

If you write a loop with a hidden loop-carried dependence inside an OpenMP target construct, the compiler will happily outline it and launch it on a device—producing race conditions or invalid answers.

```cpp
// Bad: Hidden loop-carried dependence inside an OpenMP target offload region
#include <iostream>

void running_sum(const float* input, float* output, int n) {
    // The compiler outlines this loop, but cannot fix the algorithmic dependence
    #pragma omp target teams distribute parallel for map(to: input[0:n]) map(from: output[0:n])
    for (int i = 1; i < n; ++i) {
        // ERROR: output[i] depends on output[i-1], which runs concurrently on the device!
        output[i] = output[i - 1] + input[i];
    }
}
```

The compiler transforms `#pragma omp target` by generating a device kernel and inserting runtime runtime calls to allocate memory and copy data. It does not re-architect a serial algorithm into a parallel one.

## The mechanism

When the compiler encounters a `#pragma omp target` region, it performs three primary steps during compilation:

1. **Kernel Outlining**: The body of the target region is extracted into a standalone host-callable wrapper function and a device-side kernel symbol.
2. **Data Mapping Struct Generation**: Code is injected prior to the launch to populate host runtime arguments describing memory addresses, buffer sizes, and mapping types (`to`, `from`, `alloc`, `release`, `delete`).
3. **Runtime API Substitution**: The original target block is replaced with calls to the offload runtime (such as `__tgt_target_kernel` in LLVM `libomptarget`).



The execution workflow proceeds through distinct steps:

1. **Map Entry Creation**: The host environment checks host-to-device address mapping tables managed by the runtime library.
2. **Buffer Allocation**: If a buffer is mapped with `to` or `from` and does not yet exist on the device, the runtime calls device allocation primitives.
3. **Implicit Data H2D Transfer**: Input buffers marked with `to` or `tofrom` are copied synchronously or asynchronously to the device memory space.
4. **Grid/Team Launch**: The device-side target kernel executes using the target architecture's execution model (for example, mapping OpenMP `teams` to GPU Thread Blocks and `parallel for` to Threads/Lanes).
5. **Implicit Data D2H Transfer**: Output buffers marked with `from` or `tofrom` are copied back to host memory space upon region completion.

## A worked example

Below is a complete, runnable C++ program using OpenMP target offload to perform vector addition on a device.

```cpp
#include <iostream>
#include <vector>
#include <cmath>

void vector_add_target(const float* a, const float* b, float* c, int n) {
    // 1. Explicitly map arrays: read-only input 'a' and 'b', write-only output 'c'
    #pragma omp target teams distribute parallel for \
        map(to: a[0:n], b[0:n]) \
        map(from: c[0:n])
    for (int i = 0; i < n; ++i) {
        c[i] = a[i] + b[i];
    }
}

int main() {
    const int n = 1024 * 1024;
    std::vector<float> a(n, 1.0f);
    std::vector<float> b(n, 2.0f);
    std::vector<float> c(n, 0.0f);

    vector_add_target(a.data(), b.data(), c.data(), n);

    // Verify output on host
    float max_error = 0.0f;
    for (int i = 0; i < n; ++i) {
        max_error = std::fmax(max_error, std::abs(c[i] - 3.0f));
    }

    std::cout << "Max error: " << max_error << std::endl;
    return 0;
}
```

### Explanation of key constructs

- **`#pragma omp target`**: Marks the boundary for code outlining. The compiler generates device instructions for the code enclosed in this scope and triggers host runtime invocation.
- **`teams distribute`**: Creates a league of thread teams and distributes the loop iterations across the team masters. This maps to the coarse-grained grid/block model of hardware accelerators.
- **`parallel for`**: Spreads the iterations assigned to each team across the individual worker threads within that team.
- **`map(to: a[0:n], b[0:n])`**: Explicitly instructs the runtime to allocate space for `n` elements on the device, and transfer host memory into device memory prior to kernel invocation.
- **`map(from: c[0:n])`**: Allocates space for `n` elements on the device without spending host-to-device transfer bandwidth on initialization, then transfers results back to host memory upon block exit.

## OpenMP target versus low-level kernel models

| Property | OpenMP Target Offload | Direct CUDA / HIP |
| :--- | :--- | :--- |
| **Language Boundary** | Single-source standard C/C++/Fortran | Language extensions (`__global__`, `<<<>>>`, `hipLaunchKernelGGL`) |
| **Compiler Action** | Automatic function outlining & argument marshalling | Explicit split between host compiler and device toolchain |
| **Memory Control** | Directive-based (`map` clauses, structured target data) | Explicit pointer API calls (`cudaMalloc`, `hipMemcpy`) |
| **Portability** | Multi-vendor (NVIDIA, AMD, Intel, multi-core CPU fallback) | Locked to target vendor backend driver and hardware |
| **Optimization Flexibility**| Constrained by compiler lowering strategies | Direct control over shared memory, warp shuffles, and registers |

## What the compiler and runtime can and cannot do

### What the compiler and runtime CAN do
- **Outline Execution Blocks**: Automatically extract code blocks inside target regions into host wrappers and device kernel symbols.
- **Automate Memory Allocations**: Track mapping tables to eliminate redundant memory allocations when variables remain present on the device across multiple target regions.
- **Map Structured Hierarchy**: Map OpenMP `teams`, `distribute`, and `parallel for` directives onto hardware thread blocks, warps/wavefronts, and lanes.

### What the compiler and runtime CANNOT do
- **Eliminate Loop-Carried Dependencies**: If host code contains a sequential data dependency across iterations, outlining it onto a device produces non-deterministic, incorrect output.
- **Infer Pointer Array Bounds**: Raw dynamic pointers (for example, `float* p`) cannot be automatically sized by the compiler. Explicit array slice syntax like `map(to: p[0:N])` is mandatory.
- **Hide PCIe/NVLink Latency Implicitly**: Inserting simple `#pragma omp target` blocks inside tight inner loops leads to repeated runtime map checks and synchronous memory transfers, degrading performance unless structured `#pragma omp target data` regions are used.

## Common misconceptions

### "OpenMP target automatically makes serial code safely parallel on a GPU"
False. The target region only specifies execution location and mapping behavior. You are responsible for ensuring that the loop construct contains no data races or loop-carried dependence.

### "OpenMP target always copies data back and forth every time a target region is hit"
Not necessarily. Using explicit target data environments (`#pragma omp target data` or `#pragma omp target enter data`) creates a persistent device presence. Subsequent target regions within that context reuse the device-resident pointers without incurring redundant host-device transfers.

### "OpenMP target cannot match the performance of native CUDA or HIP"
Unqualified claims of inherent slowness are inaccurate. Modern LLVM and GCC compilers emit execution code that leverages identical low-level target runtime APIs (like CUDA driver calls or ROCm HSA runtime launches). Performance differences are usually driven by mapping choices, register usage, or kernel launch configurations rather than compiler framework overhead.

## Where this leaves you

Before deploying OpenMP target offload directives in production:
1. Inspect compiler offload diagnostics (such as `-Rpass=openmp-opt` or `-fopenmp-targets` verbosity in LLVM) to verify that kernel outlining occurred without unintended fallback to host execution.
2. Verify that all arrays passed via pointers explicitly state their length in `map` directives (for example, `map(tofrom: buffer[0:count])`).
3. Audit loops for hidden cross-iteration dependencies using dynamic analysis tools or explicit array verification before applying execution mapping constructs.

## What To Read Next

- [/docs/parallel-computing/openmp-reduction-and-dependence](/docs/parallel-computing/openmp-reduction-and-dependence) — OpenMP regions, reductions, and loop-carried dependence.
- [/docs/parallel-computing/cuda-host-device-copy](/docs/parallel-computing/cuda-host-device-copy) — CUDA host, device, and memory copy mechanisms.
- [/docs/parallel-computing/sycl-for-accelerators](/docs/parallel-computing/sycl-for-accelerators) — Single-source C++ modern heterogeneous abstraction models.

![Diagram](/img/parallel/openmp-target-offload.svg)

## References

- OpenMP Architecture Review Board. *OpenMP Application Programming Interface Specification, Version 5.2 (Target Construct and Data Mapping Sections)*.
- Kirk, D. B., & Hwu, W. M. *Programming Massively Parallel Processors: A Hands-on Approach*. Morgan Kaufmann.
- Pacheco, P. *An Introduction to Parallel Programming*. Morgan Kaufmann.
