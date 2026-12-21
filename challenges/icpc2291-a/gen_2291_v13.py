#!/usr/bin/env python3
"""Independent instance generator for Codeforces 2291-A (Multi-Agent Collaboration Routing).

Writes instances in the exact statement format.  Four families, each with a
planted feasible order, so feasibility is guaranteed by construction:

  sparse  - few precedence edges (tour-like), wide windows, generous budget
  dense   - many precedence edges (DAG-shaped), medium windows, medium budget
  narrow  - tight position windows (width 1..4), so the feasible set is thin
  tight   - medium edges, mid windows, budget very close to the planted order

Usage: gen.py FAMILY N SEED OUT
"""
import random
import sys


def fmt(x, decimals=3):
    s = f"{x:.{decimals}f}"
    if "." in s:
        s = s.rstrip("0").rstrip(".")
    if s == "-0":
        s = "0"
    return s


def gen(family, n, seed):
    rng = random.Random((hash((family, n, seed)) & 0x7FFFFFFF) ^ (seed * 1000003 + n * 7919))

    # ---- planted feasible order ----
    order = list(range(n))
    rng.shuffle(order)
    pos = [0] * n
    for k, u in enumerate(order):
        pos[u] = k

    # ---- agents ----
    Q = []
    O = []
    pin = []
    pout = []
    for i in range(n):
        if family == "sparse":
            q = rng.choice([0.0, rng.uniform(0, 100)])
            o = rng.choice([0, 0, rng.randint(0, 5000), rng.randint(0, 50000)])
            pi_ = rng.randint(1, 10000)
            po = rng.randint(1, 10000)
        elif family == "dense":
            q = rng.uniform(0, 100)
            o = rng.choice([0, rng.randint(0, 500), rng.randint(0, 50000)])
            pi_ = rng.randint(1, 10000)
            po = rng.randint(1, 10000)
        elif family == "narrow":
            q = rng.uniform(0, 100)
            o = rng.randint(0, 5000)
            pi_ = rng.randint(1, 10000)
            po = rng.randint(1, 10000)
        else:  # tight
            q = rng.uniform(0, 100)
            o = rng.randint(0, 20000)
            pi_ = rng.choice([rng.randint(1, 100), rng.randint(1, 10000)])
            po = rng.randint(1, 10000)
        Q.append(round(q, 3))
        O.append(o)
        pin.append(pi_)
        pout.append(po)

    # ---- S / R matrices ----
    # S is dense random; the sparse family plants extra structure along a
    # shuffled "collaboration chain" so that a strong Hamiltonian path exists.
    S = [[0.0] * n for _ in range(n)]
    R = [[0.0] * n for _ in range(n)]
    if family == "sparse":
        chain = list(range(n))
        rng.shuffle(chain)
        boost = {}
        for k in range(n - 1):
            boost[(chain[k], chain[k + 1])] = rng.uniform(70, 100)
        for i in range(n):
            for j in range(n):
                if i == j:
                    continue
                base = boost.get((i, j))
                S[i][j] = round(base if base is not None else rng.uniform(0, 100), 3)
                R[i][j] = round(rng.uniform(0, 1), 3)
    else:
        for i in range(n):
            for j in range(n):
                if i == j:
                    continue
                S[i][j] = round(rng.uniform(0, 100), 3)
                R[i][j] = round(rng.uniform(0, 1), 3)

    # ---- precedence edges (always forward in `order`) ----
    if family == "sparse":
        m_target = n // 4
    elif family == "dense":
        m_target = 3 * n
    elif family == "narrow":
        m_target = n // 2
    else:
        m_target = n
    edges = set()
    tries = 0
    while len(edges) < m_target and tries < 40 * m_target + 100:
        tries += 1
        a = rng.randrange(n - 1)
        b = rng.randrange(a + 1, n)
        edges.add((order[a], order[b]))
    edges = sorted(edges)

    # ---- position intervals around the planted position ----
    if family == "sparse":
        width_lo, width_hi = max(1, n // 3), n
    elif family == "dense":
        width_lo, width_hi = max(2, n // 6), max(4, n // 2)
    elif family == "narrow":
        width_lo, width_hi = 1, 4
    else:
        width_lo, width_hi = 4, 12
    L = [0] * n
    Rr = [0] * n
    for i in range(n):
        p = pos[i]
        w = rng.randint(width_lo, width_hi)
        lo = max(0, p - rng.randint(0, w))
        hi = min(n - 1, lo + w)
        lo = max(0, hi - w)
        L[i] = lo
        Rr[i] = hi

    # ---- L0 ----
    L0 = rng.choice([1, rng.randint(1, 1000), rng.randint(1, 200000)])

    # ---- budget from the planted order's cost ----
    ctx = L0
    cost = 0
    for k, u in enumerate(order):
        cost += pin[u] * ctx + pout[u] * O[u]
        ctx += O[u]
    slack = {"sparse": rng.uniform(1.6, 3.0),
             "dense": rng.uniform(1.15, 1.6),
             "narrow": rng.uniform(1.3, 2.2),
             "tight": rng.uniform(1.0, 1.05)}[family]
    budget = max(1, int(cost * slack))

    out = []
    out.append(f"{n} {L0} {budget}")
    for i in range(n):
        out.append(f"{fmt(Q[i])} {O[i]} {pin[i]} {pout[i]}")
    for i in range(n):
        out.append(" ".join(fmt(v) for v in S[i]))
    for i in range(n):
        out.append(" ".join(fmt(v) for v in R[i]))
    out.append(str(len(edges)))
    for (u, v) in edges:
        out.append(f"{u + 1} {v + 1}")
    for i in range(n):
        out.append(f"{L[i] + 1} {Rr[i] + 1}")
    return "\n".join(out) + "\n", " ".join(str(u + 1) for u in order) + "\n"


def main():
    family, n, seed, path = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
    data, planted = gen(family, n, seed)
    with open(path, "w") as f:
        f.write(data)
    with open(path + ".planted", "w") as f:
        f.write(planted)
    print(f"{path} {family} n={n} seed={seed} bytes={len(data)}")


if __name__ == "__main__":
    main()
