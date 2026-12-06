---
title: "Odd-even transposition sort"
description: "Structure parallel neighbor swaps into alternating odd and even phases to sort arrays without data races."
keywords:
  - odd-even transposition sort
  - parallel sorting
  - neighbor swap
  - OpenMP loop barrier
  - data dependence
  - fine-grained synchronization
  - lock-step execution
  - parallel bubble sort variant
  - iteration phase
  - cache line ping-ponging
  - loop-carried dependence
  - thread scheduling
displayed_sidebar: parallelComputingSidebar
slug: /parallel-computing/odd-even-transposition-sort
---

In Chapter 5, we explore how core algorithms translate across parallel hardware architectures. Subchapter 5.2 focuses on search, sorting, and particle interactions, beginning here with fine-grained neighbor exchanges.

Odd-even transposition sort restructures sequential bubble sort into alternating independent comparisons that run across parallel threads. Compiler and runtime engineers study this algorithm because it demonstrates how phase-based decomposition converts linear dependency chains into lock-step parallel operations requiring frequent synchronization.

:::tip Read these first
- [/docs/parallel-computing/openmp-reduction-and-dependence](/docs/parallel-computing/openmp-reduction-and-dependence) — OpenMP regions, reductions, and loop-carried dependence
- [/docs/parallel-computing/communication-cost-and-granularity](/docs/parallel-computing/communication-cost-and-granularity) — Communication cost and granularity
:::

:::important What you should leave with
To sort data in parallel using only local neighbor swaps, you must alternate between disjoint odd-indexed and even-indexed pairs across $N$ barrier-separated phases to prevent race conditions on shared elements.
:::

## Why you should care

Sequential bubble sort scans an array, comparing adjacent elements `(i, i+1)` and swapping them when out of order. If you attempt to parallelize this loop across multiple threads directly, consecutive iterations write to the same element. For example, loop iteration `i=1` compares elements at indices 1 and 2, while iteration `i=2` compares elements at indices 2 and 3.

```c
// Sequential bubble sort loop carrying data dependence on a[i+1]
for (int i = 0; i < n - 1; i++) {
    if (a[i] > a[i + 1]) {
        swap(&a[i], &a[i + 1]);
    }
}
```

If Thread 0 processes `i=1` while Thread 1 processes `i=2`, both read and write `a[2]` simultaneously, causing a data race. Adding fine-grained mutexes around adjacent array elements introduces dynamic locking overhead that dwarfs the execution time of a single comparison.

Odd-even transposition sort resolves this race statically by dividing each pass into two distinct, non-overlapping phases.

## The mechanism

The algorithm operates over $N$ total phases for an array of size $N$. During each phase, comparisons occur only between independent, disjoint pairs of array elements:

1. **Odd Phase (0-indexed starting at 0):** Thread $k$ compares and swaps elements at indices $(2k, 2k+1)$.
2. **Even Phase (0-indexed starting at 1):** Thread $k$ compares and swaps elements at indices $(2k+1, 2k+2)$.

Because no two element pairs in a single phase share an index, all comparisons within a phase execute in parallel without locks or data races. However, a global barrier must separate the odd phase from the even phase so that all writes complete before the next pair decomposition begins.



In Phase 1, pairs `(5,1)`, `(4,2)`, and `(8,3)` are compared and swapped concurrently. In Phase 2, the boundary shifts by one element to compare `(5,2)` and `(4,3)`. The outer loop repeats this sequence $N$ times to guarantee sorted order.

## A worked example

The C program below uses OpenMP to implement parallel odd-even transposition sort on a shared array.

```c
#include <stdio.h>
#include <stdlib.h>
#include <omp.h>

void odd_even_sort(int *a, int n) {
    for (int phase = 0; phase < n; phase++) {
        if (phase % 2 == 0) {
            // Odd phase (0-indexed): compare pairs (0,1), (2,3), (4,5)...
            #pragma omp parallel for default(none) shared(a, n) schedule(static)
            for (int i = 0; i < n - 1; i += 2) {
                if (a[i] > a[i + 1]) {
                    int temp = a[i];
                    a[i] = a[i + 1];
                    a[i + 1] = temp;
                }
            }
        } else {
            // Even phase (0-indexed): compare pairs (1,2), (3,4), (5,6)...
            #pragma omp parallel for default(none) shared(a, n) schedule(static)
            for (int i = 1; i < n - 1; i += 2) {
                if (a[i] > a[i + 1]) {
                    int temp = a[i];
                    a[i] = a[i + 1];
                    a[i + 1] = temp;
                }
            }
        }
    }
}

int main(void) {
    int n = 8;
    int a[] = {7, 3, 1, 9, 4, 8, 2, 5};

    odd_even_sort(a, n);

    for (int i = 0; i < n; i++) {
        printf("%d ", a[i]);
    }
    printf("\n");
    return 0;
}
```

Let's examine how the inner parallel loops and runtime synchronization enforce correctness:

- **Line 6:** The outer `phase` loop runs $N$ times. Each iteration executes one complete comparison phase.
- **Line 7:** `phase % 2 == 0` selects the odd phase (starting at index 0).
- **Line 9:** `#pragma omp parallel for` spawns or reuses a thread team. OpenMP places an implicit barrier at the end of this loop construct.
- **Line 10:** The loop increments `i` by 2 (`i += 2`). Thread 0 handles `i=0` (modifying `a[0]` and `a[1]`), Thread 1 handles `i=2` (modifying `a[2]` and `a[3]`), ensuring memory locations do not overlap across threads.
- **Line 18:** `phase % 2 != 0` selects the even phase.
- **Line 20:** The loop starts at `i = 1` and increments by 2. This shifts pair boundaries to `(1,2)`, `(3,4)`, and `(5,6)`.
- **Barrier Enforcement:** The implicit OpenMP loop barrier at the end of line 15 guarantees that all threads finish Phase $K$ before any thread begins reading elements for Phase $K+1$.

## What the compiler and runtime can and cannot do

Understanding how compilers analyze phase-based loops clarifies why automatic vectorization and parallelization often stall on sorting algorithms.

### What the compiler can do
- **Auto-vectorize fixed pair operations:** Within a single phase, a compiler targeting SIMD instructions (such as AVX-512 or ARM Neon) can pack adjacent independent pairs into vector registers and perform vector compare-and-swap operations.
- **Unroll outer phase pairs:** If the iteration count $N$ is known at compile time, the compiler can unroll the outer loop to merge phase logic into a single basic block.

### What the runtime must manage
- **Barrier overhead:** The runtime must synchronize all threads $N$ times. If $N$ is small, thread synchronization cost dominates actual array processing time.
- **Cache line false sharing:** When two threads write to adjacent array indices that reside on the same 64-byte cache line (e.g., Thread 0 writes `a[1]` while Thread 1 writes `a[2]`), the CPU interconnect must invalidate cache lines between cores, leading to false sharing penalties.

### What neither can fix
- **Algorithmic complexity:** The theoretical execution work remains $O(N^2)$. Even with $P$ parallel processors, total time complexity is $O(N^2 / P)$. Parallel odd-even transposition sort cannot match the work efficiency of parallel mergesort or radix sort for large arrays.

## Common misconceptions

### "Odd-even transposition sort eliminates all synchronization."
It eliminates fine-grained mutexes per element pair. It still requires a global barrier between every single phase to avoid data races across phase boundaries.

### "Static scheduling always balances the load in odd-even sort."
While every thread processes an equal number of pairs, branching behavior varies based on data values. If one thread evaluates pairs that require actual memory swaps while another thread evaluates already-sorted pairs, execution paths diverge, causing thread idle time at the phase barrier.

### "This algorithm scales efficiently to large arrays on multi-core processors."
Because of its $O(N^2)$ aggregate work complexity and frequent $N$-barrier requirement, odd-even transposition sort is primarily suited for tiny fixed-size arrays inside GPU registers/shared memory or specialized FPGA sorting networks—not for general large-scale CPU dataset sorting.

## Where this leaves you

Odd-even transposition sort illustrates how to eliminate loop-carried data dependencies by decoupling array accesses into disjoint pairs across synchronized execution phases.

When designing parallel loops or SIMD kernels:
- Verify that every thread in a parallel phase operates on strict non-overlapping array indices.
- Ensure global execution barriers separate phases that shift element boundary offsets.

## What To Read Next

- [/docs/parallel-computing/openmp-reduction-and-dependence](/docs/parallel-computing/openmp-reduction-and-dependence) — OpenMP regions, reductions, and loop-carried dependence
- [/docs/parallel-computing/communication-cost-and-granularity](/docs/parallel-computing/communication-cost-and-granularity) — Communication cost and granularity
- [/docs/parallel-computing/matrix-vector-rows-and-columns](/docs/parallel-computing/matrix-vector-rows-and-columns) — Matrix-vector operations by rows and columns

![Diagram](/img/parallel/odd-even-transposition-sort.svg)

## References

- Peter Pacheco, *An Introduction to Parallel Programming*, Morgan Kaufmann.
- Ananth Grama, Anshul Gupta, George Karypis, and Vipin Kumar, *Introduction to Parallel Computing*, Addison-Wesley.

## Quiz

- [Quiz](/docs/mcq/questions/domain/parallel/daily/odd-even-transposition-sort/)
