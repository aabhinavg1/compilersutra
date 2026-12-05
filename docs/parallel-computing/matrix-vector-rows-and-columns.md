---
title: "Matrix-vector, by rows and by columns"
description: "How data partitioning choices between row-wise and column-wise matrix-vector products dictate parallel communication, synchronization, and reduction patterns."
keywords:
  - matrix-vector multiplication
  - row-wise decomposition
  - column-wise decomposition
  - parallel reduction
  - memory stride
  - data layout
  - memory access pattern
  - parallel dense linear algebra
  - distributed memory reduction
  - GPU thread mapping
  - memory coalescing
  - cache line utilization
displayed_sidebar: parallelComputingSidebar
slug: /parallel-computing/matrix-vector-rows-and-columns
---

Chapter 5 introduces dense matrix operations across different hardware platforms. Subchapter 5.1 focuses on dense kernels, beginning with matrix-vector multiplication.

 Assigning matrix rows to parallel workers lets each worker write to its own private output element. Assigning matrix columns forces multiple workers to write to the same output elements, converting independent calculations into a reduction problem.

:::tip Read these first
- [/docs/parallel-computing/decomposition-tasks-and-mapping](/docs/parallel-computing/decomposition-tasks-and-mapping) — Task decomposition, domain partitioning, and mapping
- [/docs/parallel-computing/communication-cost-and-granularity](/docs/parallel-computing/communication-cost-and-granularity) — Latency, bandwidth, and communication overhead
:::

:::important What you should leave with
Before writing a parallel loop or GPU kernel for dense algebra, trace which thread writes to which output index. Row decomposition eliminates write collisions; column decomposition requires partial sums and a reduction phase.
:::

## Why you should care

Consider the dense matrix-vector product $y = A x$, where $A$ is an $M \times N$ matrix stored in row-major order, $x$ is an input vector of size $N$, and $y$ is an output vector of size $M$.

```c
// Serial reference implementation (row-major storage)
void matvec_serial(const double* A, const double* x, double* y, int M, int N) {
    for (int i = 0; i < M; i++) {
        double sum = 0.0;
        for (int j = 0; j < N; j++) {
            sum += A[i * N + j] * x[j];
        }
        y[i] = sum;
    }
}
```

This serial algorithm can be parallelized in two distinct ways:

1. **Row-wise decomposition:** Assign each worker a subset of rows $i$.
2. **Column-wise decomposition:** Assign each worker a subset of columns $j$.

While both methods compute the same mathematical result, they generate fundamentally different communication and synchronization patterns across multi-core CPUs, clusters, and GPUs.

## The mechanism

The mapping of matrix elements to parallel execution units establishes whether output memory writes are private or shared.

```
Row-Wise Partitioning:
Worker 0: [ A_00  A_01  A_02  A_03 ] * [ x_0, x_1, x_2, x_3 ]^T -> Writes y[0] (Private)
Worker 1: [ A_10  A_11  A_12  A_13 ] * [ x_0, x_1, x_2, x_3 ]^T -> Writes y[1] (Private)

Column-Wise Partitioning:
Worker 0: [ A_00, A_10 ]^T * x_0 -> Partial sum for y[0] and y[1] \
Worker 1: [ A_01, A_11 ]^T * x_1 -> Partial sum for y[0] and y[1]  +---> Reduction Required
```

### 1. Row-wise decomposition
Each worker $k$ owns a slice of rows. To calculate its assigned elements of $y$:
- **Reads:** Worker $k$ requires access to its assigned rows of $A$ and the **entire** input vector $x$.
- **Writes:** Worker $k$ computes the final scalar value for its assigned $y[i]$ indices independently.
- **Synchronization:** None. Because each element of $y$ is owned by exactly one worker, no write collisions occur.

### 2. Column-wise decomposition
Each worker $k$ owns a slice of columns. To calculate its contribution to $y$:
- **Reads:** Worker $k$ requires its assigned columns of $A$ and only its assigned **slice** of the vector $x$.
- **Writes:** Worker $k$ produces a full-length vector of *partial sums* for $y$.
- **Synchronization:** High. The partial sum vectors from all workers must be combined using an addition reduction to produce the final vector $y$.

## A comparison

The trade-offs between row-wise and column-wise decomposition depend heavily on the underlying architecture and memory layout:

| Aspect | Row-Wise Decomposition | Column-Wise Decomposition |
| :--- | :--- | :--- |
| **Output Access** | Disjoint write targets; zero output contention. | Overlapping write targets; requires reduction or atomics. |
| **Input Access ($x$)** | Requires full broadcast/access to vector $x$. | Requires access only to local partition of $x$. |
| **Row-Major Memory Stride** | Contiguous memory reads per worker (cache-friendly). | Non-contiguous, strided reads per worker (poor cache lines). |
| **Cluster Communication** | Broadcast $x$ before computation (all-to-all/bcast). | All-reduce or reduce-scatter of $y$ after computation. |

## A worked example

The following C code demonstrates both approaches using OpenMP pragmas on a multi-core CPU, assuming a row-major matrix layout.

```c
#include <omp.h>
#include <stdlib.h>

// 1. Row-Wise Parallel Matrix-Vector Multiplication
void matvec_rows(const double* A, const double* x, double* y, int M, int N) {
    #pragma omp parallel for schedule(static)
    for (int i = 0; i < M; i++) {
        double sum = 0.0;
        // Contiguous memory access over A[i*N + j]
        for (int j = 0; j < N; j++) {
            sum += A[i * N + j] * x[j];
        }
        y[i] = sum; // Direct, conflict-free write
    }
}

// 2. Column-Wise Parallel Matrix-Vector Multiplication
void matvec_cols(const double* A, const double* x, double* y, int M, int N) {
    // Zero out the shared output array first
    #pragma omp parallel for schedule(static)
    for (int i = 0; i < M; i++) {
        y[i] = 0.0;
    }

    // Parallelize over columns: requires atomic updates or reduction buffers
    #pragma omp parallel
    {
        #pragma omp for schedule(static)
        for (int j = 0; j < N; j++) {
            double x_j = x[j];
            for (int i = 0; i < M; i++) {
                // Non-contiguous memory access over column j in row-major layout
                double contrib = A[i * N + j] * x_j;
                #pragma omp atomic
                y[i] += contrib; // Write collision without atomic/reduction
            }
        }
    }
}
```

### Line-by-line walk

- **Row-wise implementation (`matvec_rows`):**
  - Line 6: `#pragma omp parallel for` assigns distinct loop indices `i` (rows) to different threads.
  - Line 8: `sum` is local to each iteration, maintaining a private accumulator.
  - Line 10: `A[i * N + j]` accesses consecutive memory locations in row-major order, maximizing spatial locality within cache lines.
  - Line 12: `y[i] = sum` writes directly to a thread-exclusive index in array `y`.

- **Column-wise implementation (`matvec_cols`):**
  - Line 17: `#pragma omp parallel for` zeroes out output array `y`.
  - Line 25: `#pragma omp for` assigns distinct column indices `j` to different threads.
  - Line 28: `A[i * N + j]` reads elements vertically down column `j`, skipping `N` elements per iteration. This strided pattern causes severe cache line thrashing.
  - Line 30: `#pragma omp atomic` prevents race conditions when multiple threads add partial products into the shared `y[i]` element concurrently.

## What the compiler and runtime can and cannot do

- **Vectorization:** Compilers can easily auto-vectorize the inner loop of `matvec_rows` because memory reads across `j` are contiguous. Auto-vectorizing `matvec_cols` in row-major storage is significantly harder due to non-unit stride reads.
- **Atomic Overhead:** Compilers cannot optimize away atomic locks or hardware interlocks in basic column-wise loops without introducing thread-private intermediate accumulation buffers.
- **Layout Transformations:** Compilers rarely transpose large matrix allocations automatically. If data arrives in row-major format, the software runtime must process it in that layout or incur explicit data transformation costs.

## Common misconceptions

### 1. Row-wise decomposition is always superior to column-wise decomposition
**False.** If the matrix is stored in **column-major** layout (common in Fortran, MATLAB, and LAPACK), column-wise decomposition provides contiguous memory access. Furthermore, in distributed memory architectures where vector $x$ is already distributed across nodes, column decomposition eliminates the need to broadcast $x$ across the entire cluster.

### 2. Atomics make column-wise decomposition scalable
**False.** Emitting `#pragma omp atomic` guarantees correctness, but high contention on shared output locations severely bottlenecks execution. A scalable column-wise approach requires allocating thread-local output arrays followed by a multi-threaded parallel reduction.

## Where this leaves you

Inspect your data layout (row-major vs. column-major) before designing a parallel loop or kernel. Align your parallel domain partitioning with the contiguous memory axis to ensure private output writes and maximize memory bandwidth.

## What To Read Next

- [/docs/parallel-computing/decomposition-tasks-and-mapping](/docs/parallel-computing/decomposition-tasks-and-mapping) — Standard methodologies for domain partitioning
- [/docs/parallel-computing/communication-cost-and-granularity](/docs/parallel-computing/communication-cost-and-granularity) — Assessing communication overhead in collective operations
- [/docs/parallel-computing/coalescing-and-latency-hiding](/docs/parallel-computing/coalescing-and-latency-hiding) — Optimizing memory access strides for GPU architectures

## References

- Grama, A., Gupta, A., Karypis, G., and Kumar, V. *Introduction to Parallel Computing*.
- Pacheco, P. *An Introduction to Parallel Programming*.

## Quiz

- [Quiz](/docs/mcq/questions/domain/parallel/daily/matrix-vector-rows-and-columns/)
