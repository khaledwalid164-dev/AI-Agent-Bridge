#!/usr/bin/env python3
"""Independent scorer / validator for Codeforces 2291-A, written from the
statement (not from the solver's code).

  score.py INSTANCE OUTPUT

Prints one line:  OK <points> G=<g> E=<e> cost=<cost>   or   BAD <reason>
Exit code 0 on a valid order, 1 otherwise.
"""
import sys


def parse_instance(path):
    tok = open(path).read().split()
    it = iter(tok)
    n = int(next(it)); L0 = int(next(it)); B = int(next(it))
    Q = []; O = []; pin = []; pout = []
    for _ in range(n):
        Q.append(float(next(it))); O.append(int(next(it)))
        pin.append(int(next(it))); pout.append(int(next(it)))
    S = [[0.0] * n for _ in range(n)]
    for i in range(n):
        for j in range(n):
            S[i][j] = float(next(it))
    R = [[0.0] * n for _ in range(n)]
    for i in range(n):
        for j in range(n):
            R[i][j] = float(next(it))
    m = int(next(it))
    edges = []
    for _ in range(m):
        u = int(next(it)) - 1; v = int(next(it)) - 1
        edges.append((u, v))
    lo = [0] * n; hi = [0] * n
    for i in range(n):
        lo[i] = int(next(it)) - 1; hi[i] = int(next(it)) - 1
    return dict(n=n, L0=L0, B=B, Q=Q, O=O, pin=pin, pout=pout, S=S, R=R,
                edges=edges, lo=lo, hi=hi)


def score(inst, perm):
    n = inst["n"]
    if len(perm) != n:
        return None, f"expected {n} tokens, got {len(perm)}"
    if sorted(perm) != list(range(n)):
        return None, "not a permutation of 1..N"
    pos = [0] * n
    for k, u in enumerate(perm):
        pos[u] = k
    for (u, v) in inst["edges"]:
        if pos[u] >= pos[v]:
            return None, f"precedence {u + 1}->{v + 1} violated"
    for i in range(n):
        if not (inst["lo"][i] <= pos[i] <= inst["hi"][i]):
            return None, f"interval violated for agent {i + 1}"
    ctx = inst["L0"]
    cost = 0
    G = 0.0
    E = 0.0
    for k, u in enumerate(perm):
        cost += inst["pin"][u] * ctx + inst["pout"][u] * inst["O"][u]
        ctx += inst["O"][u]
        if k + 1 < n:
            v = perm[k + 1]
            G += inst["S"][u][v]
            E += inst["R"][u][v]
    if cost > inst["B"]:
        return None, f"cost {cost} > budget {inst['B']}"
    Qsum = sum(inst["Q"])
    U = Qsum + 100.0 * (n - 1)
    quality = (Qsum + G) / U if U > 0 else 1.0
    pts = 100.0 * quality * pow(2.718281828459045, -cost / inst["B"]) * pow(2.718281828459045, -0.002 * E)
    return (pts, G, E, cost), None


def main():
    inst = parse_instance(sys.argv[1])
    raw = open(sys.argv[2]).read().split()
    try:
        perm = [int(x) - 1 for x in raw]
    except ValueError:
        print("BAD non-integer output token")
        return 1
    res, err = score(inst, perm)
    if res is None:
        print(f"BAD {err}")
        return 1
    pts, G, E, cost = res
    print(f"OK {pts:.6f} G={G:.3f} E={E:.3f} cost={cost} budget={inst['B']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
