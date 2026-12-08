---
title: "N-Body: All Pairs and the Reduced Force"
description: "Compare the basic all-pairs n-body algorithm with the reduced-force variant to analyze loop-carried write hazards and synchronization costs."
keywords:
  - n-body simulation
  - all pairs algorithm
  - reduced force
  - Newton third law
  - loop dependence
  - atomic operations
  - data race
  - parallel reduction
  - thread safety
  - OpenMP parallel for
  - memory contention
  - particle simulation
displayed_sidebar: parallelComputingSidebar
slug: /parallel-computing/n-body-all-pairs
---

An algorithmic optimization that cuts total floating-point operations in half can degrade parallel performance if it introduces concurrent write hazards. In an $n$-body simulation, applying Newton's third law eliminates half of the force calculations, but transforms independent writes into shared memory updates that require atomic operations or intermediate thread-private buffers.

:::tip Read these first
- [/docs/parallel-computing/openmp-reduction-and-dependence](/docs/parallel-computing/openmp-reduction-and-dependence) for how loop-carried dependences dictate privatization and synchronization strategies.
- [/docs/parallel-computing/cpp-atomics-and-memory-order](/docs/parallel-computing/cpp-atomics-and-memory-order) for hardware costs associated with shared atomic writes across CPU cores.
:::

:::important What you should leave with
Reducing floating-point math by reusing symmetric interactions ($f_\{ij\} = -f_\{ji\}$) creates write conflicts across threads. You must evaluate whether the cost of atomic updates or privatization memory overhead exceeds the savings from evaluating fewer pairwise forces.
:::

## Why you should care

Consider an $n$-body simulation calculating pairwise gravitational forces for $N$ particles. The straightforward implementation iterates over all $N^2$ pairs. Thread $i$ computes forces exerted on body $i$ by all other bodies $j$ and writes the result exclusively to its assigned memory location `forces[i]`.

```c
// Basic N-body solver: N^2 interactions, independent writes per particle
#pragma omp parallel for
for (int i = 0; i < N; i++) {
    double fx = 0.0, fy = 0.0, fz = 0.0;
    for (int j = 0; j < N; j++) {
        if (i == j) continue;
        double dx = pos_x[j] - pos_x[i];
        double dy = pos_y[j] - pos_y[i];
        double dz = pos_z[j] - pos_z[i];
        double dist_sq = dx*dx + dy*dy + dz*dz + EPSILON_SQ;
        double inv_dist = 1.0 / sqrt(dist_sq);
        double inv_dist3 = inv_dist * inv_dist * inv_dist;
        double f = G * mass[i] * mass[j] * inv_dist3;
        fx += f * dx;
        fy += f * dy;
        fz += f * dz;
    }
    forces_x[i] = fx;
    forces_y[i] = fy;
    forces_z[i] = fz;
}
```

This basic algorithm does $N(N-1)$ interaction checks. Memory accesses are cleanly partitioned: each thread reads global position and mass arrays, but writes exclusively to its assigned index in `forces_x`, `forces_y`, and `forces_z`. Because there are no write-write conflicts across threads, the parallel loop requires zero synchronization.

By Newton's third law, the force exerted by body $j$ on body $i$ is equal and opposite to the force exerted by body $i$ on body $j$ ($f_\{ij\} = -f_\{ji\}$). Reusing this force reduces total interaction evaluations from $N(N-1)$ to $N(N-1)/2$. However, when thread $i$ computes the interaction for pair $(i, j)$, it must update both `forces[i]` and `forces[j]`. If thread $k$ simultaneously processes pair $(k, j)$, both threads write to `forces[j]` at the same time, causing a data race.

## The mechanism

The basic solver and the reduced-force solver represent a fundamental trade-off between floating-point operation count and memory access independence.

### Basic Solver ($N^2$ Algorithm)

Each body $i$ evaluates all interactions independently:

$$f_i = \sum_\{j \neq i\} f_\{ij\}$$

Each thread accumulates forces into local scalar variables (`fx`, `fy`, `fz`) and writes to destination memory once at the end of the outer loop iteration.

```
Basic Solver Memory Access Pattern (No Race Conditions):

Thread 0 (i=0): Reads Pos[0..N-1]  ==> Writes Forces[0]
Thread 1 (i=1): Reads Pos[0..N-1]  ==> Writes Forces[1]
Thread 2 (i=2): Reads Pos[0..N-1]  ==> Writes Forces[2]
```

### Reduced Force Solver ($N(N-1)/2$ Algorithm)

The inner loop only iterates over indices $j > i$:

```
Reduced Solver Memory Access Pattern (Write Hazards):

Thread 0 (i=0, j=2): Computes f_02 ==> Updates Forces[0] AND Forces[2]
Thread 1 (i=1, j=2): Computes f_12 ==> Updates Forces[1] AND Forces[2]  <-- DATA RACE ON Forces[2]
```



To eliminate the race condition in the reduced solver, you have two options:
1. **Atomic Operations**: Use atomic additions to update `forces[i]` and `forces[j]`. This incurs hardware cache coherence penalties due to line bouncing across sockets or cores.
2. **Privatization (Thread-local storage)**: Provide a dedicated `forces` buffer array of size $N$ for each thread. Threads accumulate forces locally without contention. After the loop, a parallel reduction sums the per-thread force arrays into the global array.

## A comparison

The following table summarizes the structural differences between the two implementations:

| Attribute | Basic Solver ($N^2$) | Reduced Force Solver ($N(N-1)/2$) |
| :--- | :--- | :--- |
| **Interaction Evaluations** | $N(N-1)$ | $\frac\{N(N-1)\}\{2\}$ |
| **Write Memory Access** | Exclusive (1 target per thread) | Shared (2 targets per interaction) |
| **Synchronization Cost** | None | Atomics or explicit barrier reduction |
| **Extra Memory Space** | $O(1)$ | $O(P \times N)$ if privatized |
| **Loop Load Balance** | Uniform across all threads | Triangular (requires dynamic/guided schedule) |

Notice that the reduced force loop has a triangular structure: outer iteration `i=0` evaluates $N-1$ pairs, while `i=N-2` evaluates only 1 pair. A simple static loop partition leaves higher-numbered threads idle, requiring dynamic or guided schedule configurations.

## A worked example

Below is a complete C file with OpenMP demonstrating both approaches.

```c
#include <stdio.h>
#include <stdlib.h>
#include <math.h>
#include <omp.h>

#define EPSILON_SQ 1e-9
#define G 6.674e-11

void nbody_basic(int n, const double* px, const double* py, const double* pz,
                 const double* mass, double* fx, double* fy, double* fz) {
    #pragma omp parallel for schedule(static)
    for (int i = 0; i < n; i++) {
        double loc_fx = 0.0, loc_fy = 0.0, loc_fz = 0.0;
        for (int j = 0; j < n; j++) {
            if (i == j) continue;
            double dx = px[j] - px[i];
            double dy = py[j] - py[i];
            double dz = pz[j] - pz[i];
            double dist_sq = dx*dx + dy*dy + dz*dz + EPSILON_SQ;
            double inv_dist = 1.0 / sqrt(dist_sq);
            double inv_dist3 = inv_dist * inv_dist * inv_dist;
            double f = G * mass[i] * mass[j] * inv_dist3;

            loc_fx += f * dx;
            loc_fy += f * dy;
            loc_fz += f * dz;
        }
        fx[i] = loc_fx;
        fy[i] = loc_fy;
        fz[i] = loc_fz;
    }
}

void nbody_reduced_atomic(int n, const double* px, const double* py, const double* pz,
                          const double* mass, double* fx, double* fy, double* fz) {
    // Clear output arrays
    #pragma omp parallel for schedule(static)
    for (int i = 0; i < n; i++) {
        fx[i] = 0.0;
        fy[i] = 0.0;
        fz[i] = 0.0;
    }

    // Triangular loop requires dynamic or guided scheduling for load balance
    #pragma omp parallel for schedule(guided)
    for (int i = 0; i < n; i++) {
        for (int j = i + 1; j < n; j++) {
            double dx = px[j] - px[i];
            double dy = py[j] - py[i];
            double dz = pz[j] - pz[i];
            double dist_sq = dx*dx + dy*dy + dz*dz + EPSILON_SQ;
            double inv_dist = 1.0 / sqrt(dist_sq);
            double inv_dist3 = inv_dist * inv_dist * inv_dist;
            double f = G * mass[i] * mass[j] * inv_dist3;

            double dfx = f * dx;
            double dfy = f * dy;
            double dfz = f * dz;

            // Force on body i (add)
            #pragma omp atomic
            fx[i] += dfx;
            #pragma omp atomic
            fy[i] += dfy;
            #pragma omp atomic
            fz[i] += dfz;

            // Force on body j (subtract: f_ji = -f_ij)
            #pragma omp atomic
            fx[j] -= dfx;
            #pragma omp atomic
            fy[j] -= dfy;
            #pragma omp atomic
            fz[j] -= dfz;
        }
    }
}
```

### Explanation of key design points

1. **`nbody_basic` loop structure**:
   - Lines 10–11: `#pragma omp parallel for schedule(static)` distributes equal chunks of body indices to threads. Every body does $n-1$ math steps.
   - Lines 23–25: Each thread updates only `fx[i]`, `fy[i]`, and `fz[i]`. Memory writes are private to the assigned body, preventing cache ping-ponging.

2. **`nbody_reduced_atomic` loop structure**:
   - Line 39: `#pragma omp parallel for schedule(guided)` distributes iterations dynamically in non-uniform batch sizes. This offsets the triangular iteration domain ($j = i + 1 \dots n-1$).
   - Lines 52–63: `#pragma omp atomic` updates `fx[i]`, `fy[i]`, `fz[i]`, `fx[j]`, `fy[j]`, and `fz[j]`. On a high thread-count multi-socket node, atomic instructions cause cache lines containing particle forces to bounce continuously between CPU core caches, introducing severe memory latency penalties.

## What the compiler and the runtime can and cannot do

- **The compiler cannot convert the basic solver to the reduced solver automatically.** The compiler does not infer the mathematical symmetry $f_\{ij\} = -f_\{ji\}$ across complex floating-point loop computations.
- **The compiler cannot auto-parallelize the reduced solver without explicit synchronization directives.** If configured to auto-parallelize, the compiler will refuse to parallelize the inner loop of the reduced solver because `fx[j]` creates an unsafe write dependence across loop iterations.
- **The runtime can balance triangular iteration spaces.** Using `schedule(guided)` or `schedule(dynamic)` in OpenMP mitigates load imbalance, but runtime scheduling overhead cannot fix cache-line contention caused by frequent atomic writes.

## Common misconceptions

### 1. "Halving arithmetic operations always doubles throughput."
Fewer floating-point instructions do not guarantee faster runtime. If the basic solver runs bound by execution ports and vector pipelines, while the reduced solver becomes bound by atomic write latency or cache-coherence stall cycles, the basic solver can outperform the reduced force implementation on multi-core CPUs.

### 2. "Static scheduling works fine for the reduced solver."
Static scheduling assigns equal ranges of outer loop index `i` to threads. Thread 0 evaluates almost $N$ interactions per loop iteration, whereas the highest-numbered thread evaluates almost zero. Without dynamic or guided scheduling, half of the parallel worker threads idle for most of the execution window.

### 3. "Atomics are cheap if collision probability is low."
Even if two threads rarely update the same index $j$ simultaneously, the hardware atomic instruction (`LOCK ADD` on x86) invalidates cache line states across L1/L2 caches regardless of whether a physical conflict occurs on that exact clock cycle.

## Where this leaves you

Before choosing an $n$-body force solver strategy:
1. Benchmark the $N^2$ basic solver against the reduced-force version at target core counts and problem sizes ($N$).
2. If using reduced forces, compare atomic updates against privatization (allocating thread-local arrays of size $P \times N$ followed by a parallel reduction step).
3. If thread count $P$ is large and memory bandwidth is constrained, prefer basic $N^2$ or domain-decomposition methods (like Barnes-Hut or Fast Multipole Method) over atomic global reduced-force implementations.

## What To Read Next

- [/docs/parallel-computing/openmp-schedules](/docs/parallel-computing/openmp-schedules) — Learn how static, dynamic, and guided schedules handle triangular iteration domains.
- [/docs/parallel-computing/cpp-atomics-and-memory-order](/docs/parallel-computing/cpp-atomics-and-memory-order) — Understand hardware memory bus and cache line locking mechanisms during atomic updates.
- [/docs/parallel-computing/fundamentals/amdahls-and-gustafsons-law](/docs/parallel-computing/fundamentals/amdahls-and-gustafsons-law) — Analyze how serialization overheads bound parallel scalability.

![Diagram](/img/parallel/n-body-all-pairs.svg)

## References

- Pacheco, Peter. *An Introduction to Parallel Programming*. Morgan Kaufmann.
- Grama, Ananth, Anshul Gupta, George Karypis, and Vipin Kumar. *Introduction to Parallel Computing*. Addison-Wesley.

## Quiz

- [Quiz](/docs/mcq/questions/domain/parallel/daily/n-body-all-pairs/)
