---
title: "A profile, not a guess: Reading GPU Timelines and Rooflines"
description: "Learn how to use timeline traces and roofline models with tools like nsys and rocprof to identify host-device copy bottlenecks and compute vs. bandwidth limits."
keywords:
  - GPU profiling
  - timeline trace
  - roofline model
  - arithmetic intensity
  - memory bandwidth bound
  - compute bound
  - nsys
  - Nsight Systems
  - rocprof
  - ROCm Profiler
  - host to device copy
  - kernel execution time
displayed_sidebar: parallelComputingSidebar
slug: /parallel-computing/reading-a-parallel-profile
---

In GPU computing, intuition about execution bottlenecks is frequently incorrect. Optimizing a kernel based on guesses often leads to spending engineering effort on code paths that contribute negligibly to total execution wall-clock time.

This lesson forms part of **Chapter 4: The GPU**, under **Subchapter 4.5: Reading the run**. We examine how execution timelines and roofline models transform raw execution metrics into precise target opportunities for runtime schedulers and compiler engineers.

:::tip Read these first
- [/docs/parallel-computing/cuda-host-device-copy](/docs/parallel-computing/cuda-host-device-copy) — Host-device copies, streams, and host synchronization limits.
- [/docs/gpu/optimizations](/docs/gpu/optimizations) — Execution levers: occupancy, memory coalescing, and shared memory usage.
:::

:::important What you should leave with
Before modifying host dispatch logic or rewriting kernel instructions, inspect a timeline trace to verify whether the bottleneck resides in memory movement or execution execution, and check a roofline plot to confirm if the kernel is limited by memory bandwidth or peak arithmetic hardware throughput.
:::

## Why you should care

Consider an application that processes large data arrays on a GPU device. A developer notices slow overall execution and assumes the GPU arithmetic kernel is slow, proceeding to manually unroll loops and vectorize instructions. 

However, the actual performance bottleneck might stem from implicit host-to-device memory synchronization or redundant synchronous data copies occurring on the main host thread.

```cpp
// Host dispatch loop with implicit synchronization overhead
for (int i = 0; i < num_iterations; ++i) {
    // Explicit synchronous host-to-device memory copy
    cudaMemcpy(d_in, h_in + i * chunk_size, chunk_bytes, cudaMemcpyHostToDevice);

    // Launch kernel on default stream 0
    process_chunk<<<grid_dim, block_dim>>>(d_out, d_in, chunk_size);

    // Synchronous device-to-host transfer forces host thread to block
    cudaMemcpy(h_out + i * chunk_size, d_out, chunk_bytes, cudaMemcpyDeviceToHost);
}
```

If the runtime spends 80% of its total elapsed wall-clock time stalled during synchronous `cudaMemcpy` operations over the PCIe bus, optimizing the inner loops of `process_chunk` will yield negligible overall speedup. Without a structured profile, developers risk spending time optimizing the wrong hardware subsystem.

## The mechanism

GPU performance analysis relies on two primary analytical representations:

1. **The Timeline Trace**: Shows hardware and software events along a temporal axis. It reveals serialization, queue latency, memory copy overheads, and stream idle time.
2. **The Roofline Model**: Plots achievable performance (GFLOPs/sec or baseline work units/sec) against **Arithmetic Intensity** (FLOPs per byte of DRAM memory traffic). It identifies whether a kernel is bound by memory bandwidth or peak compute capacity.

### Timeline Analysis

Tools such as `nsys` (NVIDIA Nsight Systems) and `rocprof` (ROCm Profiler) instrument runtime APIS and trace hardware queue submissions. The timeline maps host thread scheduling calls alongside execution streams on the target device.

Key elements visible in a timeline trace include:
- **Host Call Duration**: Time spent by the CPU thread issuing runtime calls (e.g., `cudaLaunchKernel` or `hipMemcpyAsync`).
- **Memory Copies**: Host-to-Device (H2D) and Device-to-Host (D2H) transfers across system buses.
- **Kernel Execution Blocks**: Duration and queue placement of individual SIMT kernels.
- **Synchronization Gaps**: Bubbles where device execution stalls waiting for dependency resolution or host commands.

### The Roofline Model

The Roofline model establishes an absolute upper bound on performance based on hardware limits and memory access patterns.

```text
Performance Limit = min( Peak Arithmetic Performance,  Memory Bandwidth × Arithmetic Intensity )
```

- **Arithmetic Intensity ($I$)**: Defined as FLOPs per byte transferred to/from main device memory ($I = \frac\{\text\{Work\}\}\{\text\{Bytes Traced\}\}$).
- **Memory Bandwidth Bound**: If a kernel operates at a low arithmetic intensity (left side of the roofline knee point), its performance ceiling is constrained by memory transfer rates.
- **Compute Bound**: If a kernel operates at high arithmetic intensity (right side of the knee point), its ceiling is constrained by the raw execution throughput of the arithmetic logic units.



## A worked example

To make timeline profiles readable with native tools like `nsys` or `rocprof`, application codes use annotation APIs (such as NVTX for NVIDIA platforms or ROCTX for AMD platforms). Annotation ranges group execution phases directly within execution traces.

```cpp
#include <hip/hip_runtime.h>
#include <roctx.h> // Header for ROCTX annotation profiling

__global__ void vector_scale(float* data, float factor, int N) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < N) {
        data[idx] *= factor;
    }
}

int main() {
    const int N = 1048576;
    const size_t bytes = N * sizeof(float);

    float *h_data = (float*)malloc(bytes);
    float *d_data;
    hipMalloc(&d_data, bytes);

    hipStream_t stream;
    hipStreamCreate(&stream);

    // Annotate Host-to-Device Memory Transfer phase
    roctxRangePush("H2D_Transfer");
    hipMemcpyAsync(d_data, h_data, bytes, hipMemcpyHostToDevice, stream);
    roctxRangePop();

    // Annotate Kernel Computation phase
    roctxRangePush("Kernel_Execution");
    int threadsPerBlock = 256;
    int blocksPerGrid = (N + threadsPerBlock - 1) / threadsPerBlock;
    hipLaunchKernelGGL(vector_scale, dim3(blocksPerGrid), dim3(threadsPerBlock), 0, stream, d_data, 2.5f, N);
    roctxRangePop();

    // Annotate Device-to-Host Memory Transfer phase
    roctxRangePush("D2H_Transfer");
    hipMemcpyAsync(h_data, d_data, bytes, hipMemcpyDeviceToHost, stream);
    roctxRangePop();

    // Ensure all commands in stream complete before host evaluation
    hipStreamSynchronize(stream);

    hipStreamDestroy(stream);
    hipFree(d_data);
    free(h_data);
    return 0;
}
```

### Profiling Line-by-Line Mechanics

1. **`#include <roctx.h>`**: Includes user-annotation macro markers that pass markers into `rocprof` traces (or `#include <nvtx3/nvToolsExt.h>` when targeting `nsys`).
2. **`roctxRangePush("H2D_Transfer")` / `roctxRangePop()`**: Surrounds host launch primitives. The profiling tool brackets API calls directly in the trace viewer timeline alongside hardware engine events.
3. **`hipMemcpyAsync(..., stream)`**: Submits the memory copy asynchronously to the hardware queue. The timeline will register both the immediate submission duration on the host thread and the deferred actual copy execution on the DMA transfer engine.
4. **`hipLaunchKernelGGL(...)`**: Enqueues the execution kernel. The profile reveals the execution latency gap between host queue submission and actual warp execution start on the target SIMT compute units.
5. **`hipStreamSynchronize(stream)`**: Forces host blocking until all enqueued tasks in the stream drain completely. In a profile, this call appears as an active host wait state until the hardware finishes the last `D2H_Transfer` operation.

Command-line tools extract profiles directly from executable outputs without source modification by instrumenting hardware registers:

```bash
# Tracing NVIDIA executables using Nsight Systems
nsys profile --trace=cuda,nvtx --output=profile_run ./my_executable

# Tracing AMD executables using ROCm Profiler
rocprof --roctx-trace --hip-trace ./my_executable
```

## What the compiler and runtime can and cannot do

Understanding where responsibility lies prevents misdirected profiling analysis:

### The Runtime and Driver
- **Can**: Pipeline asynchronous operations across distinct streams, overlapping H2D memory copies with compute kernels where hardware copy engines allow.
- **Cannot**: Automatically eliminate synchronous host calls (`cudaMemcpy` or `hipMemcpy`) if the user code relies on synchronous semantics.

### The Compiler
- **Can**: Unroll internal loops, fuse mathematical operations (e.g., Fused Multiply-Add), and reorder instructions to reduce register pressure within a kernel context.
- **Cannot**: Transform a fundamental memory-bandwidth-bound algorithm (e.g., element-wise vector addition) into a compute-bound algorithm.
- **Cannot**: Automatically detect missing asynchronous stream dependencies across discrete host launch commands.

## Common misconceptions

### "High GPU utilization metrics mean optimal code performance"
A GPU reporting 99% usage may simply mean that compute units are kept occupied waiting for global DRAM memory transactions to return. Utilization metrics indicate whether the hardware is active, not whether it is executing arithmetic operations efficiently.

### "Optimizing assembly or kernel loops is always the first step"
If a timeline trace indicates that memory transfer overheads or host synchronization delays dominate total runtime, tuning assembly or register usage yields no perceptible application-level gains.

### "Kernel execution time matches host launch timing"
Kernel launches are asynchronous queue insertions. The host thread returns almost immediately after enqueuing work. Measuring kernel execution time using CPU clock timestamps (`std::chrono`) around a kernel launch without explicit stream synchronization measures queue dispatch latency, not actual GPU execution duration.

## Where this leaves you

Before applying compiler flags, altering register allocation bounds, or rewriting SIMT instruction loops:

1. Capture an execution trace using `nsys` or `rocprof`.
2. Inspect the timeline trace to confirm whether overall execution is limited by host-side API synchronization, memory transfers over system buses, or execution on the GPU compute engines.
3. Calculate arithmetic intensity and check a roofline plot to determine whether performance is constrained by global memory bandwidth or peak arithmetic execution limits.

## What To Read Next

- [/docs/parallel-computing/measuring-parallel-performance](/docs/parallel-computing/measuring-parallel-performance) — Establishing baseline timing metrics and measuring true parallel performance.
- [/docs/gpu/what_is_gpu](/docs/gpu/what_is_gpu) — Understanding SIMT architecture lanes and execution pipelines.
- [/docs/compilers/techblog/register-pressure-on-gpu/](/docs/compilers/techblog/register-pressure-on-gpu/) — Analyzing how register allocations impact warp occupancy on hardware.

![Diagram](/img/parallel/reading-a-parallel-profile.svg)

## References

- Kirk, D. B., & Hwu, W. M. *Programming Massively Parallel Processors: A Hands-on Approach*. Morgan Kaufmann.
- Grama, A., Gupta, A., Karypis, G., & Kumar, V. *Introduction to Parallel Computing*. Addison-Wesley.

## Quiz

- [Quiz](/docs/mcq/questions/domain/parallel/daily/reading-a-parallel-profile/)
