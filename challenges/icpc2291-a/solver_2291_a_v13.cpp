#if defined(__GNUC__) && !defined(__clang__)
#pragma GCC optimize("O3,unroll-loops")
#endif
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <unordered_map>
#include <functional>
#include <vector>

using namespace std;
using i8 = int8_t;
using u8 = uint8_t;
using i16 = int16_t;
using i32 = int32_t;
using u32 = uint32_t;
using i64 = int64_t;
using u64 = uint64_t;
using i128 = __int128;

namespace FastIO {
static constexpr size_t BUF_SIZE = 1 << 20;
static char buf[BUF_SIZE];
static size_t buf_pos = 0, buf_len = 0;

static inline int next_char() {
  if (buf_pos >= buf_len) {
    buf_len = fread(buf, 1, BUF_SIZE, stdin);
    buf_pos = 0;
    if (buf_len == 0) return EOF;
  }
  return static_cast<unsigned char>(buf[buf_pos++]);
}

static inline bool skip_ws(int& c) {
  c = next_char();
  while (c != EOF && c <= ' ') c = next_char();
  return c != EOF;
}

static inline long long read_ll() {
  int c;
  if (!skip_ws(c)) return 0;
  bool neg = false;
  if (c == '-') { neg = true; c = next_char(); }
  long long v = 0;
  while (c >= '0' && c <= '9') {
    v = v * 10 + (c - '0');
    c = next_char();
  }
  return neg ? -v : v;
}

static inline int read_int() { return static_cast<int>(read_ll()); }

static inline int32_t read_milli() {
  int c;
  if (!skip_ws(c)) return 0;
  bool neg = false;
  if (c == '-') { neg = true; c = next_char(); }
  int32_t ip = 0;
  while (c >= '0' && c <= '9') {
    ip = ip * 10 + (c - '0');
    c = next_char();
  }
  int32_t fp = 0;
  if (c == '.') {
    int mult = 100;
    c = next_char();
    while (c >= '0' && c <= '9') {
      fp += (c - '0') * mult;
      mult /= 10;
      c = next_char();
    }
  }
  int32_t res = ip * 1000 + fp;
  return neg ? -res : res;
}
}  // namespace FastIO

struct Timer {
  chrono::steady_clock::time_point start_tp;
  double limit_sec;
  explicit Timer(double limit_s = 3.79)
      : start_tp(chrono::steady_clock::now()), limit_sec(limit_s) {}
  inline double elapsed() const {
    return chrono::duration<double>(chrono::steady_clock::now() - start_tp).count();
  }
  inline double remaining() const { return limit_sec - elapsed(); }
};

struct XorShift64 {
  u64 state;
  explicit XorShift64(u64 seed = 88172645463325252ULL) : state(seed) {}
  inline u64 next_u64() {
    u64 x = state;
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    return state = x;
  }
  inline int next_int(int lo, int hi) {
    if (hi <= lo) return lo;
    return lo + static_cast<int>(next_u64() % static_cast<u64>(hi - lo + 1));
  }
  inline double next_double() {
    return static_cast<double>(next_u64() >> 11) * (1.0 / 9007199254740992.0);
  }
};

struct Bitset512 {
  u64 w[8];
  inline void clear() { memset(w, 0, sizeof(w)); }
  inline void set(int b) { w[b >> 6] |= (1ULL << (b & 63)); }
  inline void reset(int b) { w[b >> 6] &= ~(1ULL << (b & 63)); }
  inline bool test(int b) const { return (w[b >> 6] >> (b & 63)) & 1ULL; }
  inline void or_with(const Bitset512& o) {
    for (int i = 0; i < 8; ++i) w[i] |= o.w[i];
  }
  inline bool intersects(const Bitset512& o) const {
    for (int i = 0; i < 8; ++i) {
      if (w[i] & o.w[i]) return true;
    }
    return false;
  }
  inline bool intersects_outside(const Bitset512& o, const Bitset512& excl) const {
    for (int i = 0; i < 8; ++i) {
      if ((w[i] & o.w[i]) & ~excl.w[i]) return true;
    }
    return false;
  }
  inline int popcount() const {
    int c = 0;
    for (int i = 0; i < 8; ++i) c += __builtin_popcountll(w[i]);
    return c;
  }
  inline bool none() const {
    for (int i = 0; i < 8; ++i) if (w[i]) return false;
    return true;
  }
};

class SolverV13 {
 private:
  Timer timer;
  XorShift64 rng;

  int N = 0, M = 0;
  long long L0 = 0, B = 0;

  vector<int32_t> Q_m, S_m, R_m;
  vector<long long> O, pin, pout;

  vector<vector<int>> adj, rev_adj;
  vector<uint8_t> has_edge;
  vector<int> orig_l, orig_r, prop_l, prop_r, topo_order;
  vector<int> wspt_order, wspt_pos;

  vector<Bitset512> desc_bs, anc_bs;

  static constexpr int CAND_K = 32;
  static constexpr int TOP_K = 16;
  vector<vector<int>> cand_succ, cand_pred, top_succ, top_pred;

  vector<int> chain_next, chain_prev;
  vector<double> chain_bonus;

  i64 Q_sum_m = 0;
  double Q_val = 0.0, U_val = 0.0, G_est = 0.0;
  double slack_ratio = 0.0;
  bool is_tour_regime = false;

  vector<int> pi, pos, min_succ_pos, max_pred_pos;
  vector<i128> P_O, P_pin;

  i128 cur_cost = 0;
  i64 cur_G_m = 0, cur_E_m = 0;

  vector<int> best_pi, cc_best_pi, div_pi, edge_basin_pi;
  vector<pair<double, vector<int>>> tour_pool;
  double best_points = -1.0, cc_best_points = -1.0, div_points = -1.0, edge_basin_score = -1e30;
  i128 best_cost = 0;
  i64 best_G_m = 0, best_E_m = 0;
  bool has_feasible = false, has_cc_feasible = false, has_div = false, has_edge_basin = false;

  vector<uint8_t> pen;
  vector<double> W_edge;
  double W_lam_ref = -1.0;

  vector<double> scat_dp;
  vector<int8_t> scat_par;
  vector<i128> scat_Omask;

  inline uint8_t mat_pen(int u, int v) const { return pen[u * N + v]; }
  inline int32_t mat_S(int u, int v) const { return S_m[u * N + v]; }
  inline int32_t mat_R(int u, int v) const { return R_m[u * N + v]; }
  inline bool edge_uv(int u, int v) const { return has_edge[u * N + v] != 0; }
  inline double mat_W(int u, int v) const { return W_edge[u * N + v]; }

  void refresh_W_edge(double g_ref) {
    double lam = (U_val > 0.0) ? (1.0 / max(1e-6, Q_val + g_ref)) : 0.0;
    if (W_lam_ref > 0.0 && abs(lam - W_lam_ref) <= 1e-4 * W_lam_ref) return;
    W_lam_ref = lam;
    double lm = lam * 0.001, em = 0.002 * 0.001;
    int nn = N * N;
    for (int idx = 0; idx < nn; ++idx) {
      W_edge[idx] = lm * static_cast<double>(S_m[idx]) - em * static_cast<double>(R_m[idx]);
    }
  }

  inline double compute_points(i64 G_m, i64 E_m, i128 cost) const {
    if (cost > B) return 0.0;
    double qg = static_cast<double>(Q_sum_m + G_m) * 0.001;
    double quality = (U_val > 0.0) ? (qg / U_val) : 1.0;
    double e_val = static_cast<double>(E_m) * 0.001;
    return 100.0 * quality * exp(-static_cast<double>(cost) / static_cast<double>(B)) *
           exp(-0.002 * e_val);
  }

  inline double compute_sa_obj(i64 G_m, i64 E_m, i128 cost, double pen_lambda,
                               double cost_mult = 1.0) const {
    double q_term = (U_val > 0.0) ? log(max(1e-18, static_cast<double>(Q_sum_m + G_m) * 0.001)) : 0.0;
    double c_ratio = cost_mult * (static_cast<double>(cost) / static_cast<double>(B));
    double e_term = -0.002 * (static_cast<double>(E_m) * 0.001);
    double obj = q_term - c_ratio + e_term;
    if (cost > B) {
      double over = static_cast<double>(cost - B) / static_cast<double>(B);
      double quad = (has_feasible && static_cast<double>(best_cost) > 0.96 * static_cast<double>(B)) ? 4.0 : 10.0;
      obj -= pen_lambda * (over + over * over * quad);
    }
    return obj;
  }

  void full_eval(const vector<int>& perm, i128& out_cost, i64& out_G_m, i64& out_E_m) const {
    i128 ctx = L0, cost = 0;
    i64 G_m = 0, E_m = 0;
    int sz = static_cast<int>(perm.size());
    for (int k = 0; k < sz; ++k) {
      int u = perm[k];
      cost += static_cast<i128>(pin[u]) * ctx + static_cast<i128>(pout[u]) * O[u];
      ctx += O[u];
      if (k + 1 < sz) {
        int v = perm[k + 1];
        G_m += mat_S(u, v);
        E_m += mat_R(u, v);
      }
    }
    out_cost = cost;
    out_G_m = G_m;
    out_E_m = E_m;
  }

  int count_shared_arcs(const vector<int>& a, const vector<int>& b) const {
    if (N < 2 || static_cast<int>(a.size()) != N || static_cast<int>(b.size()) != N) return N;
    vector<int> nxt_a(N, -1);
    for (int k = 0; k + 1 < N; ++k) nxt_a[a[k]] = a[k + 1];
    int shared = 0;
    for (int k = 0; k + 1 < N; ++k) {
      if (nxt_a[b[k]] == b[k + 1]) shared++;
    }
    return shared;
  }

  void push_tour_pool(const vector<int>& cand_pi, double pts) {
    if (static_cast<int>(cand_pi.size()) != N) return;
    for (auto& tp : tour_pool) {
      if (count_shared_arcs(tp.second, cand_pi) >= N - 4) {
        if (pts > tp.first + 1e-12) { tp.first = pts; tp.second = cand_pi; }
        return;
      }
    }
    if (static_cast<int>(tour_pool.size()) < 8) {
      tour_pool.push_back({pts, cand_pi});
    } else {
      int worst = 0;
      for (int i = 1; i < 8; ++i) if (tour_pool[i].first < tour_pool[worst].first) worst = i;
      if (pts > tour_pool[worst].first) tour_pool[worst] = {pts, cand_pi};
    }
  }

  void update_diverse_pools(const vector<int>& cand_pi, i64 G_m, i64 E_m, i128 cost, double pts) {
    if (cost > B || !has_feasible || N < 4) return;
    int shared = count_shared_arcs(cand_pi, best_pi);
    double sim = static_cast<double>(shared) / static_cast<double>(N - 1);
    if (sim <= 0.88) {
      if (!has_div || pts > div_points + 1e-12) {
        div_pi = cand_pi;
        div_points = pts;
        has_div = true;
      }
      push_tour_pool(cand_pi, pts);
    } else if (sim <= 0.95 && !has_div) {
      div_pi = cand_pi;
      div_points = pts;
      has_div = true;
      push_tour_pool(cand_pi, pts);
    }
    if (sim <= 0.93 && pts >= best_points - 3.0) {
      double qg = static_cast<double>(Q_sum_m + G_m) * 0.001;
      double quality = (U_val > 0.0) ? (qg / U_val) : 1.0;
      double e_val = static_cast<double>(E_m) * 0.001;
      double es = log(max(1e-12, quality)) - 0.002 * e_val - 0.35 * (static_cast<double>(cost) / static_cast<double>(B));
      if (!has_edge_basin || es > edge_basin_score + 1e-12) {
        edge_basin_pi = cand_pi;
        edge_basin_score = es;
        has_edge_basin = true;
      }
    }
  }

  void rebuild_aux() {
    P_O[0] = 0;
    P_pin[0] = 0;
    for (int k = 0; k < N; ++k) {
      int u = pi[k];
      pos[u] = k;
      P_O[k + 1] = P_O[k] + O[u];
      P_pin[k + 1] = P_pin[k] + pin[u];
    }
    for (int u = 0; u < N; ++u) {
      int mn = N;
      for (int v : adj[u]) mn = min(mn, pos[v]);
      min_succ_pos[u] = mn;
      int mx = -1;
      for (int p : rev_adj[u]) mx = max(mx, pos[p]);
      max_pred_pos[u] = mx;
    }
    full_eval(pi, cur_cost, cur_G_m, cur_E_m);
  }

  void update_prefix_range(int l_idx, int r_idx) {
    for (int k = l_idx; k <= r_idx; ++k) pos[pi[k]] = k;
    for (int k = l_idx; k < N; ++k) {
      int u = pi[k];
      P_O[k + 1] = P_O[k] + O[u];
      P_pin[k + 1] = P_pin[k] + pin[u];
    }
  }

  inline void refresh_deg_bounds(int u) {
    int mn = N;
    for (int v : adj[u]) mn = min(mn, pos[v]);
    min_succ_pos[u] = mn;
    int mx = -1;
    for (int p : rev_adj[u]) mx = max(mx, pos[p]);
    max_pred_pos[u] = mx;
    for (int v : adj[u]) {
      int m2 = -1;
      for (int p : rev_adj[v]) m2 = max(m2, pos[p]);
      max_pred_pos[v] = m2;
    }
    for (int p : rev_adj[u]) {
      int m2 = N;
      for (int v : adj[p]) m2 = min(m2, pos[v]);
      min_succ_pos[p] = m2;
    }
  }

  void record_best(bool from_cc = false) {
    if (cur_cost <= B) {
      double pts = compute_points(cur_G_m, cur_E_m, cur_cost);
      if (!has_feasible || pts > best_points) {
        vector<int> old_best;
        i64 old_G = best_G_m, old_E = best_E_m;
        i128 old_C = best_cost;
        double old_pts = best_points;
        bool had = has_feasible;
        if (had) old_best = std::move(best_pi);

        best_points = pts;
        best_cost = cur_cost;
        best_G_m = cur_G_m;
        best_E_m = cur_E_m;
        best_pi = pi;
        has_feasible = true;
        if (had) update_diverse_pools(old_best, old_G, old_E, old_C, old_pts);
      } else {
        update_diverse_pools(pi, cur_G_m, cur_E_m, cur_cost, pts);
      }
      if (from_cc) {
        push_tour_pool(pi, pts);
        if (!has_cc_feasible || pts > cc_best_points) {
          cc_best_points = pts;
          cc_best_pi = pi;
          has_cc_feasible = true;
        }
      }
    }
  }

  void propagate_constraints() {
    prop_l = orig_l;
    prop_r = orig_r;

    vector<int> indeg(N, 0);
    for (int u = 0; u < N; ++u) {
      for (int v : adj[u]) indeg[v]++;
    }
    vector<int> q;
    q.reserve(N);
    for (int u = 0; u < N; ++u) {
      if (indeg[u] == 0) q.push_back(u);
    }
    topo_order.clear();
    topo_order.reserve(N);
    for (size_t head = 0; head < q.size(); ++head) {
      int u = q[head];
      topo_order.push_back(u);
      for (int v : adj[u]) {
        if (--indeg[v] == 0) q.push_back(v);
      }
    }

    desc_bs.assign(N, Bitset512{});
    anc_bs.assign(N, Bitset512{});
    for (int i = N - 1; i >= 0; --i) {
      int u = topo_order[i];
      desc_bs[u].clear();
      for (int v : adj[u]) {
        desc_bs[u].set(v);
        desc_bs[u].or_with(desc_bs[v]);
      }
    }
    for (int i = 0; i < N; ++i) {
      int u = topo_order[i];
      anc_bs[u].clear();
      for (int p : rev_adj[u]) {
        anc_bs[u].set(p);
        anc_bs[u].or_with(anc_bs[p]);
      }
    }

    for (int u = 0; u < N; ++u) {
      prop_l[u] = max(prop_l[u], anc_bs[u].popcount());
      prop_r[u] = min(prop_r[u], N - 1 - desc_bs[u].popcount());
    }
    for (int it = 0; it < 10; ++it) {
      for (int u : topo_order) {
        for (int v : adj[u]) prop_l[v] = max(prop_l[v], prop_l[u] + 1);
      }
      for (int i = N - 1; i >= 0; --i) {
        int u = topo_order[i];
        for (int v : adj[u]) prop_r[u] = min(prop_r[u], prop_r[v] - 1);
      }
    }

    wspt_order.resize(N);
    for (int i = 0; i < N; ++i) wspt_order[i] = i;
    sort(wspt_order.begin(), wspt_order.end(), [&](int a, int b) {
      i128 lhs = static_cast<i128>(pin[a]) * O[b];
      i128 rhs = static_cast<i128>(pin[b]) * O[a];
      if (lhs != rhs) return lhs > rhs;
      if (pin[a] != pin[b]) return pin[a] > pin[b];
      if (O[a] != O[b]) return O[a] < O[b];
      return a < b;
    });
    wspt_pos.resize(N);
    for (int r = 0; r < N; ++r) wspt_pos[wspt_order[r]] = r;

    // Estimate G_est from top legal outgoing edges + detect tour vs dense-DAG regime
    vector<double> best_out(N, 0.0);
    double sum_S = 0.0;
    for (int u = 0; u < N; ++u) {
      double mx = 0.0;
      for (int v = 0; v < N; ++v) {
        if (u == v) continue;
        sum_S += static_cast<double>(mat_S(u, v)) * 0.001;
        if (!desc_bs[v].test(u) && !desc_bs[u].intersects(anc_bs[v]) &&
            prop_l[u] + 1 <= prop_r[v] && prop_r[u] + 1 >= prop_l[v]) {
          mx = max(mx, static_cast<double>(mat_S(u, v)) * 0.001);
        }
      }
      best_out[u] = mx;
    }
    sort(best_out.begin(), best_out.end());
    double top1_sum = 0.0;
    for (int i = 1; i < N; ++i) top1_sum += best_out[i];
    double avg_S = (N > 1) ? (sum_S / (static_cast<double>(N) * (N - 1))) : 0.0;
    G_est = max(avg_S * (N - 1), 0.85 * top1_sum);

    // Quick WSPT feasible topological lower-cost estimate
    vector<int> wperm;
    vector<int> windeg(N, 0);
    for (int u = 0; u < N; ++u) for (int v : adj[u]) windeg[v]++;
    vector<int> wready;
    for (int u = 0; u < N; ++u) if (windeg[u] == 0) wready.push_back(u);
    vector<uint8_t> wused(N, 0);
    i128 ctx = L0, wspt_c = 0;
    for (int k = 0; k < N; ++k) {
      int pick = -1;
      for (int u : wready) {
        if (prop_l[u] <= k && prop_r[u] == k) { pick = u; break; }
      }
      if (pick == -1) {
        int best_r = N + 1;
        for (int u : wready) {
          if (prop_l[u] <= k && prop_r[u] >= k && wspt_pos[u] < best_r) {
            best_r = wspt_pos[u];
            pick = u;
          }
        }
      }
      if (pick == -1) break;
      wused[pick] = 1;
      wspt_c += static_cast<i128>(pin[pick]) * ctx + static_cast<i128>(pout[pick]) * O[pick];
      ctx += O[pick];
      wperm.push_back(pick);
      for (size_t i = 0; i < wready.size(); ++i) {
        if (wready[i] == pick) { wready[i] = wready.back(); wready.pop_back(); break; }
      }
      for (int v : adj[pick]) if (--windeg[v] == 0) wready.push_back(v);
    }
    if (static_cast<int>(wperm.size()) == N) {
      slack_ratio = static_cast<double>(static_cast<i128>(B) - wspt_c) / max(1.0, static_cast<double>(B));
    } else {
      slack_ratio = 0.0;
    }
    is_tour_regime = (M <= N / 4 && slack_ratio >= 0.22);
    refresh_W_edge(G_est);
  }

  // ===================== PHASE 1A: Multi-Gamma Asymmetric Cycle Cover + Karp-Steele Patching + Reduced-Cost Candidates =====================
  // Solve (N+1)x(N+1) Hungarian, extract reduced-cost candidate sets, patch cycles with Karp-Steele,
  // extract DAG-safe chains, schedule chains, and polish.
  void run_cycle_cover_and_candidates(double deadline_sec) {
    if (N < 3) return;
    cand_succ.assign(N, {});
    cand_pred.assign(N, {});
    top_succ.assign(N, {});
    top_pred.assign(N, {});
    chain_next.assign(N, -1);
    chain_prev.assign(N, -1);
    chain_bonus.assign(N, 0.0);

    double wG_m = (U_val > 0.0) ? (0.001 / max(1.0, Q_val + G_est)) : 0.0;
    double wE_m = 0.002 * 0.001;
    double wC = 1.0 / static_cast<double>(B);

    const int n = N + 1;
    const double INF = 1e15;
    vector<double> cost_mat(static_cast<size_t>(n) * n, INF);
    vector<double> u_pot(n + 1, 0.0), v_pot(n + 1, 0.0), minv(n + 1, 0.0);
    vector<int> p(n + 1, 0), way(n + 1, 0), hcnt(N, 0);
    vector<uint8_t> used_h(n + 1, 0);

    // Precompute legal edge flags and base gain-risk
    vector<uint8_t> edge_legal(static_cast<size_t>(N) * N, 0);
    vector<double> eg_mat(static_cast<size_t>(N) * N, 0.0);
    vector<double> inv_mat(static_cast<size_t>(N) * N, 0.0);
    for (int i = 0; i < N; ++i) {
      for (int j = 0; j < N; ++j) {
        if (i == j || desc_bs[j].test(i) || desc_bs[i].intersects(anc_bs[j])) continue;
        int lo = max(prop_l[i] + 1, prop_l[j]);
        int hi = min(prop_r[i] + 1, prop_r[j]);
        if (lo > hi) continue;
        size_t idx = static_cast<size_t>(i) * N + j;
        edge_legal[idx] = 1;
        eg_mat[idx] = wG_m * static_cast<double>(mat_S(i, j)) - wE_m * static_cast<double>(mat_R(i, j));
        i128 inv = (static_cast<i128>(pin[j]) * O[i] > static_cast<i128>(pin[i]) * O[j])
                       ? (static_cast<i128>(pin[j]) * O[i] - static_cast<i128>(pin[i]) * O[j])
                       : 0;
        inv_mat[idx] = wC * static_cast<double>(inv) * (1.0 + 0.04 * abs(wspt_pos[i] - wspt_pos[j]));
      }
    }

    double gammas_tour[4] = {0.45, 4.0, 0.0, 1.5};
    double gammas_dense[2] = {0.45, 0.0};
    const double* gammas = is_tour_regime ? gammas_tour : gammas_dense;
    int num_gammas = is_tour_regime ? 4 : 2;
    bool built_cands = false, built_zero_top = false;
    // Hungarian solve at an arbitrary gamma; leaves the assignment in `p`.
    auto do_hungarian = [&](double gamma) {
        fill(cost_mat.begin(), cost_mat.end(), INF);
        for (int i = 0; i < N; ++i) {
          double* row = &cost_mat[static_cast<size_t>(i) * n];
          const size_t base_i = static_cast<size_t>(i) * N;
          for (int j = 0; j < N; ++j) {
            if (edge_legal[base_i + j]) {
              row[j] = -(eg_mat[base_i + j] - gamma * inv_mat[base_i + j]);
            }
          }
          row[N] = (prop_r[i] == N - 1 && desc_bs[i].none()) ? 0.0 : 1e6;
        }
        for (int j = 0; j < N; ++j) {
          cost_mat[static_cast<size_t>(N) * n + j] = (prop_l[j] == 0 && anc_bs[j].none()) ? 0.0 : 1e6;
        }

        fill(u_pot.begin(), u_pot.end(), 0.0);
        fill(v_pot.begin(), v_pot.end(), 0.0);
        fill(p.begin(), p.end(), 0);
        for (int i = 1; i <= n; ++i) {
          p[0] = i;
          int j0 = 0;
          fill(minv.begin(), minv.end(), 1e30);
          fill(used_h.begin(), used_h.end(), 0);
          do {
            used_h[j0] = 1;
            int i0 = p[j0], j1 = 0;
            double delta = 1e30;
            const double* row = &cost_mat[static_cast<size_t>(i0 - 1) * n];
            for (int j = 1; j <= n; ++j) {
              if (!used_h[j]) {
                double cur = row[j - 1] - u_pot[i0] - v_pot[j];
                if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
                if (minv[j] < delta) { delta = minv[j]; j1 = j; }
              }
            }
            for (int j = 0; j <= n; ++j) {
              if (used_h[j]) { u_pot[p[j]] += delta; v_pot[j] -= delta; }
              else { minv[j] -= delta; }
            }
            j0 = j1;
          } while (p[j0] != 0);
          do {
            int j1 = way[j0];
            p[j0] = p[j1];
            j0 = j1;
          } while (j0);
        }
    };
    vector<pair<double, double>> gamma_cost;  // (gamma, patched tour cost)

    for (int gi = 0; gi < num_gammas; ++gi) {
      if ((is_tour_regime ? (gi >= 2) : (gi >= 1)) && timer.elapsed() >= deadline_sec) break;
      double gamma = gammas[gi];

      do_hungarian(gamma);

      if (!built_cands || (!built_zero_top && gamma == 0.0)) {
        bool do_cands = !built_cands;
        bool do_zero = (!built_zero_top && gamma == 0.0);
        if (do_cands) built_cands = true;
        if (do_zero) built_zero_top = true;
        vector<int> best_s(N, -1), best_p(N, -1);
        vector<double> best_s_rc(N, 1e30), sec_s_rc(N, 1e30);
        vector<double> best_p_rc(N, 1e30), sec_p_rc(N, 1e30);
        vector<vector<pair<double, int>>> all_cp(N);
        for (int u = 0; u < N; ++u) all_cp[u].reserve(N);

        for (int u = 0; u < N; ++u) {
          vector<pair<double, int>> cs;
          cs.reserve(N);
          const double* row = &cost_mat[static_cast<size_t>(u) * n];
          double uu = u_pot[u + 1];
          for (int v = 0; v < N; ++v) {
            if (!edge_legal[static_cast<size_t>(u) * N + v]) continue;
            double rc = row[v] - uu - v_pot[v + 1];
            cs.push_back({rc, v});
            all_cp[v].push_back({rc, u});
            if (do_cands) {
              if (rc < best_s_rc[u]) { sec_s_rc[u] = best_s_rc[u]; best_s_rc[u] = rc; best_s[u] = v; }
              else if (rc < sec_s_rc[u]) { sec_s_rc[u] = rc; }
              if (rc < best_p_rc[v]) { sec_p_rc[v] = best_p_rc[v]; best_p_rc[v] = rc; best_p[v] = u; }
              else if (rc < sec_p_rc[v]) { sec_p_rc[v] = rc; }
            }
          }
          int kc = min(CAND_K, static_cast<int>(cs.size()));
          if (kc > 0) {
            partial_sort(cs.begin(), cs.begin() + kc, cs.end(),
                         [](const auto& a, const auto& b) { return a.first < b.first; });
            if (do_cands) {
              for (int i = 0; i < kc; ++i) cand_succ[u].push_back(cs[i].second);
            }
            if (do_zero) {
              top_succ[u].clear();
              for (int i = 0; i < min(TOP_K, kc); ++i) top_succ[u].push_back(cs[i].second);
            }
          }
        }
        for (int v = 0; v < N; ++v) {
          auto& cp = all_cp[v];
          int kc = min(CAND_K, static_cast<int>(cp.size()));
          if (kc > 0) {
            partial_sort(cp.begin(), cp.begin() + kc, cp.end(),
                         [](const auto& a, const auto& b) { return a.first < b.first; });
            if (do_cands) {
              for (int i = 0; i < kc; ++i) cand_pred[v].push_back(cp[i].second);
            }
            if (do_zero) {
              top_pred[v].clear();
              for (int i = 0; i < min(TOP_K, kc); ++i) top_pred[v].push_back(cp[i].second);
            }
          }
        }

        if (do_cands) {
          for (int u = 0; u < N; ++u) {
            for (int i = 0; i < min(TOP_K, static_cast<int>(cand_succ[u].size())); ++i) top_succ[u].push_back(cand_succ[u][i]);
            for (int i = 0; i < min(TOP_K, static_cast<int>(cand_pred[u].size())); ++i) top_pred[u].push_back(cand_pred[u][i]);
          }
          // Mutual Best-Partner Heavy Chains
          struct LinkCand { double sc; int u, v; };
          vector<LinkCand> links;
          links.reserve(N);
          for (int u = 0; u < N; ++u) {
            int v = best_s[u];
            if (v < 0 || best_p[v] != u) continue;
            i128 inv = static_cast<i128>(pin[v]) * O[u] - static_cast<i128>(pin[u]) * O[v];
            double eg = eg_mat[static_cast<size_t>(u) * N + v];
            if (inv > 0) {
              if (static_cast<i128>(pin[u]) * O[v] * 2 < static_cast<i128>(pin[v]) * O[u]) continue;
              if (eg <= 0.0) continue;
            }
            double m1 = (sec_s_rc[u] < 1e25) ? (sec_s_rc[u] - best_s_rc[u]) : 0.0;
            double m2 = (sec_p_rc[v] < 1e25) ? (sec_p_rc[v] - best_p_rc[v]) : 0.0;
            double inv_pen = (inv > 0) ? (static_cast<double>(inv) * wC) : 0.0;
            double lsc = eg + 0.5 * min(m1, m2) - 0.5 * inv_pen;
            if (lsc > 0.0) links.push_back({lsc, u, v});
          }
          sort(links.begin(), links.end(), [](const LinkCand& a, const LinkCand& b) { return a.sc > b.sc; });
          vector<int> root(N);
          vector<Bitset512> c_nodes(N), c_anc(N), c_desc(N);
          for (int i = 0; i < N; ++i) {
            root[i] = i;
            c_nodes[i].clear();
            c_nodes[i].set(i);
            c_anc[i] = anc_bs[i];
            c_desc[i] = desc_bs[i];
          }
          for (const auto& lc : links) {
            int u = lc.u, v = lc.v;
            if (chain_next[u] != -1 || chain_prev[v] != -1) continue;
            int r1 = root[u], r2 = root[v];
            if (r1 == r2 || c_desc[r2].intersects(c_nodes[r1])) continue;
            Bitset512 comb = c_nodes[r1];
            comb.or_with(c_nodes[r2]);
            if (c_desc[r1].intersects_outside(c_anc[r2], comb)) continue;
            chain_next[u] = v;
            chain_prev[v] = u;
            chain_bonus[u] = lc.sc;
            c_nodes[r1] = comb;
            c_anc[r1].or_with(c_anc[r2]);
            c_desc[r1].or_with(c_desc[r2]);
            for (int x = v; x != -1; x = chain_next[x]) root[x] = r1;
          }
        }
      }

      vector<int> nxt(n, -1);
      for (int j = 1; j <= n; ++j) {
        int r = p[j] - 1, c = j - 1;
        nxt[r] = c;
      }

      // Karp-Steele Minimum-Loss Cycle Patching + DAG-safe fallback
      vector<int> perm;
      karp_steele_to_perm(nxt, cost_mat, n, wG_m, wE_m, hcnt, perm);
      if (static_cast<int>(perm.size()) == N) {
        {
          i128 cc_cost;
          i64 cc_g, cc_e;
          full_eval(perm, cc_cost, cc_g, cc_e);
          gamma_cost.push_back({gamma, static_cast<double>(cc_cost)});
        }
        pi = std::move(perm);
        rebuild_aux();
        if (cur_cost > B) {
          // Cost-annealed Dinkelbach block relocate until feasible
          double cms[] = {2.0, 8.0, 40.0, 200.0};
          for (double cm : cms) {
            unbounded_block_reloc(cm, true, deadline_sec + 0.04, 1);
            if (cur_cost <= B) break;
          }
          if (cur_cost > B) repair_budget(0.015);
        }
        if (cur_cost <= B) {
          record_best(true);
        }
      }
    }
#ifdef V13_ENABLE_GAMMA
    if (timer.elapsed() + 0.05 < deadline_sec) {
      secant_gamma_extra(wG_m, wE_m, wC, n, cost_mat, u_pot, v_pot, p, way, minv, used_h,
                         hcnt, edge_legal, eg_mat, inv_mat, gamma_cost, deadline_sec,
                         [&](double g) { do_hungarian(g); });
    }
#endif
  }


  // One or two secant steps on the (gamma -> patched tour cost) curve.  The fixed
  // grid either lands far below the budget, wasting room for collaboration gain,
  // or above it; interpolate the gamma whose patched cost hits the target and
  // solve once more with the same Hungarian machinery.
  void secant_gamma_extra(double wG_m, double wE_m, double wC, int n,
                          vector<double>& cost_mat, vector<double>& u_pot, vector<double>& v_pot,
                          vector<int>& p, vector<int>& way, vector<double>& minv, vector<uint8_t>& used_h,
                          vector<int>& hcnt, const vector<uint8_t>& edge_legal,
                          const vector<double>& eg_mat, const vector<double>& inv_mat,
                          vector<pair<double, double>>& gamma_cost, double deadline_sec,
                          const function<void(double)>& do_hungarian) {
    if (gamma_cost.size() < 2 || timer.elapsed() >= deadline_sec) return;
    const double target = 0.92 * static_cast<double>(B);
    for (int step = 0; step < 2 && timer.elapsed() < deadline_sec; ++step) {
      double g1 = gamma_cost[0].first, c1 = gamma_cost[0].second;
      double g2 = gamma_cost[1].first, c2 = gamma_cost[1].second;
      bool have = false;
      for (size_t a = 0; a < gamma_cost.size() && !have; ++a) {
        for (size_t b = a + 1; b < gamma_cost.size(); ++b) {
          double ca = gamma_cost[a].second, cb = gamma_cost[b].second;
          if ((ca - target) * (cb - target) <= 0.0 && ca != cb) {
            g1 = gamma_cost[a].first; c1 = ca;
            g2 = gamma_cost[b].first; c2 = cb;
            have = true;
            break;
          }
        }
      }
      if (!have) {
        double bestd = 1e300;
        for (size_t a = 0; a < gamma_cost.size(); ++a) {
          for (size_t b = a + 1; b < gamma_cost.size(); ++b) {
            double ca = gamma_cost[a].second, cb = gamma_cost[b].second;
            if (ca == cb) continue;
            double d = min(abs(ca - target), abs(cb - target));
            if (d < bestd) {
              bestd = d;
              g1 = gamma_cost[a].first; c1 = ca;
              g2 = gamma_cost[b].first; c2 = cb;
            }
          }
        }
        if (bestd > 1e299) return;
      }
      double gn = g1 + (target - c1) * (g2 - g1) / (c2 - c1);
      gn = min(12.0, max(-2.0, gn));
      bool seen = false;
      for (auto& gc : gamma_cost) if (abs(gc.first - gn) < 1e-6) { seen = true; break; }
      if (seen) return;
      do_hungarian(gn);
      vector<int> nxt(n, -1);
      for (int j = 1; j <= n; ++j) nxt[p[j] - 1] = j - 1;
      vector<int> perm;
      karp_steele_to_perm(nxt, cost_mat, n, wG_m, wE_m, hcnt, perm);
      if (static_cast<int>(perm.size()) != N) return;
      i128 cc_cost;
      i64 cc_g, cc_e;
      full_eval(perm, cc_cost, cc_g, cc_e);
      gamma_cost.push_back({gn, static_cast<double>(cc_cost)});
      pi = perm;
      rebuild_aux();
      if (cur_cost > B) {
        double cms[] = {2.0, 8.0, 40.0, 200.0};
        for (double cm : cms) {
          unbounded_block_reloc(cm, true, min(deadline_sec, timer.elapsed() + 0.04), 1);
          if (cur_cost <= B) break;
        }
        if (cur_cost > B) repair_budget(0.015);
      }
      if (cur_cost <= B) record_best(true);
    }
  }

  void karp_steele_to_perm(vector<int>& nxt, const vector<double>& cost_mat, int n,
                           double wG_m, double wE_m, vector<int>& hcnt, vector<int>& out_perm) {
    out_perm.clear();
    vector<int> cyc_id(n, -1);
    vector<vector<int>> cyc_nodes;
    for (int i = 0; i < n; ++i) {
      if (cyc_id[i] != -1) continue;
      int cid = static_cast<int>(cyc_nodes.size());
      cyc_nodes.emplace_back();
      int cur = i;
      while (cyc_id[cur] == -1) {
        cyc_id[cur] = cid;
        cyc_nodes[cid].push_back(cur);
        cur = nxt[cur];
      }
    }

    int active_cycs = static_cast<int>(cyc_nodes.size());
    vector<uint8_t> broken_cyc(active_cycs, 0);
    while (active_cycs > 1) {
      int min_cid = -1, min_sz = n + 1;
      for (int c = 0; c < static_cast<int>(cyc_nodes.size()); ++c) {
        if (!broken_cyc[c] && !cyc_nodes[c].empty() && static_cast<int>(cyc_nodes[c].size()) < min_sz) {
          min_sz = static_cast<int>(cyc_nodes[c].size());
          min_cid = c;
        }
      }
      if (min_cid == -1) break;
      double best_loss = 1e14;
      int bu1 = -1, bu2 = -1;
      for (int u1 : cyc_nodes[min_cid]) {
        int v1 = nxt[u1];
        if (v1 < 0) continue;
        double c11 = cost_mat[static_cast<size_t>(u1) * n + v1];
        const double* r1 = &cost_mat[static_cast<size_t>(u1) * n];
        for (int u2 = 0; u2 < n; ++u2) {
          if (cyc_id[u2] == min_cid || nxt[u2] < 0) continue;
          int v2 = nxt[u2];
          double c12 = r1[v2], c21 = cost_mat[static_cast<size_t>(u2) * n + v1];
          if (c12 > 1e12 || c21 > 1e12) continue;
          double loss = (c12 + c21) - (c11 + cost_mat[static_cast<size_t>(u2) * n + v2]);
          if (loss < best_loss) { best_loss = loss; bu1 = u1; bu2 = u2; }
        }
      }
      if (bu1 != -1) {
        int v1 = nxt[bu1], v2 = nxt[bu2];
        nxt[bu1] = v2;
        nxt[bu2] = v1;
        int target_cid = cyc_id[bu2];
        for (int x : cyc_nodes[min_cid]) {
          cyc_id[x] = target_cid;
          cyc_nodes[target_cid].push_back(x);
        }
        cyc_nodes[min_cid].clear();
        active_cycs--;
      } else {
        // Cannot merge min_cid legally due to DAG constraints; mark broken and cut worst edge
        int worst_u = cyc_nodes[min_cid][0];
        double worst_c = -1e30;
        for (int u1 : cyc_nodes[min_cid]) {
          double c = cost_mat[static_cast<size_t>(u1) * n + nxt[u1]];
          if (c > worst_c) { worst_c = c; worst_u = u1; }
        }
        nxt[worst_u] = -1;
        broken_cyc[min_cid] = 1;
        active_cycs--;
      }
    }

    // Extract paths (single path starting from N if Karp-Steele merged everything!)
    vector<int> prv(N, -1), path_nxt(N, -1);
    for (int i = 0; i < N; ++i) {
      int j = nxt[i];
      if (j >= 0 && j < N && cost_mat[static_cast<size_t>(i) * n + j] < 1e12) {
        path_nxt[i] = j;
        prv[j] = i;
      }
    }
    // Check if there's any remaining cycle among 0..N-1 (only possible if broken_cyc triggered)
    vector<uint8_t> vis(N, 0);
    for (int i = 0; i < N; ++i) {
      if (vis[i] || path_nxt[i] == -1) continue;
      int cur = i;
      while (cur != -1 && !vis[cur]) { vis[cur] = 1; cur = path_nxt[cur]; }
      if (cur != -1 && vis[cur] == 1) {
        int bu = cur, st = cur;
        double wc = cost_mat[static_cast<size_t>(cur) * n + path_nxt[cur]];
        cur = path_nxt[cur];
        while (cur != st) {
          double c = cost_mat[static_cast<size_t>(cur) * n + path_nxt[cur]];
          if (c > wc) { wc = c; bu = cur; }
          cur = path_nxt[cur];
        }
        prv[path_nxt[bu]] = -1;
        path_nxt[bu] = -1;
      }
      cur = i;
      while (cur != -1 && vis[cur] == 1) { vis[cur] = 2; cur = path_nxt[cur]; }
    }

    // Extract maximal DAG/interval-valid chains
    vector<vector<int>> chains;
    for (int i = 0; i < N; ++i) {
      if (prv[i] != -1) continue;
      vector<int> raw;
      int c = i;
      while (c != -1) { raw.push_back(c); c = path_nxt[c]; }
      int st = 0, sz = static_cast<int>(raw.size());
      while (st < sz) {
        int en = st, wl = prop_l[raw[st]], wr = prop_r[raw[st]];
        while (en + 1 < sz) {
          int cu = raw[en + 1], t = en + 1 - st;
          int nwl = max(wl, prop_l[cu] - t), nwr = min(wr, prop_r[cu] - t);
          if (nwl > nwr) break;
          bool dok = true;
          for (int q = st; q <= en; ++q) {
            if (desc_bs[cu].test(raw[q])) { dok = false; break; }
          }
          if (!dok) break;
          wl = nwl; wr = nwr; en++;
        }
        chains.emplace_back(raw.begin() + st, raw.begin() + en + 1);
        st = en + 1;
      }
    }

    // Fast path: 1 intact valid chain!
    if (chains.size() == 1 && static_cast<int>(chains[0].size()) == N) {
      out_perm = std::move(chains[0]);
      return;
    }

    // Schedule chains topologically with Hall/EDF feasibility check
    int C = static_cast<int>(chains.size());
    vector<int> c_head(C, 0), node_c(N);
    for (int c = 0; c < C; ++c) for (int x : chains[c]) node_c[x] = c;
    vector<uint8_t> placed(N, 0);
    out_perm.reserve(N);
    int k = 0, prev_u = -1;
    while (k < N) {
      int best_c = -1, urg_c = -1, urg_cnt = 0;
      double best_sc = -1e30;
      for (int c = 0; c < C; ++c) {
        int h = c_head[c], len = static_cast<int>(chains[c].size()) - h;
        if (len <= 0) continue;
        int cl = 0, cr = N - 1;
        bool ready = true;
        for (int t = 0; t < len; ++t) {
          int x = chains[c][h + t];
          cl = max(cl, prop_l[x] - t);
          cr = min(cr, prop_r[x] - t);
          for (int pn : rev_adj[x]) {
            if (!placed[pn] && node_c[pn] != c) { ready = false; break; }
          }
          if (!ready) break;
        }
        if (!ready || k < cl || k > cr) continue;
        fill(hcnt.begin() + k + len, hcnt.end(), 0);
        bool edf_ok = true;
        for (int x = 0; x < N; ++x) {
          if (!placed[x] && node_c[x] != c) {
            if (prop_r[x] < k + len) { edf_ok = false; break; }
            hcnt[max(k + len, prop_r[x])]++;
          }
        }
        if (!edf_ok) continue;
        int acc = 0;
        for (int d = k + len; d < N; ++d) {
          acc += hcnt[d];
          if (acc > d - (k + len) + 1) { edf_ok = false; break; }
        }
        if (!edf_ok) continue;
        if (cr == k) { urg_c = c; urg_cnt++; }
        int hu = chains[c][h];
        double link = (prev_u >= 0) ? (wG_m * mat_S(prev_u, hu) - wE_m * mat_R(prev_u, hu)) : 0.0;
        double wspt_avg = 0.0;
        for (int t = 0; t < len; ++t) wspt_avg += wspt_pos[chains[c][h + t]];
        wspt_avg /= len;
        double sc = link - 0.002 * (wspt_avg / N) + 0.001 / static_cast<double>(cr - k + 1);
        if (sc > best_sc) { best_sc = sc; best_c = c; }
      }
      if (urg_cnt == 1) best_c = urg_c;
      if (best_c != -1) {
        int h = c_head[best_c], len = static_cast<int>(chains[best_c].size()) - h;
        for (int t = 0; t < len; ++t) {
          int x = chains[best_c][h + t];
          out_perm.push_back(x);
          placed[x] = 1;
          prev_u = x;
          k++;
        }
        c_head[best_c] = static_cast<int>(chains[best_c].size());
      } else {
        int bu = -1;
        double bsc = -1e30;
        for (int x = 0; x < N; ++x) {
          if (placed[x] || k < prop_l[x] || k > prop_r[x]) continue;
          bool rok = true;
          for (int pn : rev_adj[x]) if (!placed[pn]) { rok = false; break; }
          if (!rok) continue;
          fill(hcnt.begin() + k + 1, hcnt.end(), 0);
          bool eok = true;
          for (int y = 0; y < N; ++y) {
            if (!placed[y] && y != x) {
              if (prop_r[y] < k + 1) { eok = false; break; }
              hcnt[max(k + 1, prop_r[y])]++;
            }
          }
          if (!eok) continue;
          int acc = 0;
          for (int d = k + 1; d < N; ++d) {
            acc += hcnt[d];
            if (acc > d - k) { eok = false; break; }
          }
          if (!eok) continue;
          double link = (prev_u >= 0) ? (wG_m * mat_S(prev_u, x) - wE_m * mat_R(prev_u, x)) : 0.0;
          double sc = link - 0.002 * (static_cast<double>(wspt_pos[x]) / N) + ((prop_r[x] == k) ? 1e6 : 0.0);
          if (sc > bsc) { bsc = sc; bu = x; }
        }
        if (bu == -1) { out_perm.clear(); return; }
        int c = node_c[bu], h = c_head[c], pc = h;
        while (chains[c][pc] != bu) pc++;
        if (pc == h) {
          c_head[c]++;
        } else {
          vector<int> pref(chains[c].begin() + h, chains[c].begin() + pc);
          c_head[c] = pc + 1;
          int nc = static_cast<int>(chains.size());
          chains.push_back(std::move(pref));
          c_head.push_back(0);
          for (int y : chains[nc]) node_c[y] = nc;
          C++;
        }
        out_perm.push_back(bu);
        placed[bu] = 1;
        prev_u = bu;
        k++;
      }
    }
  }

  // ===================== PHASE 1B: Bidirectional WSPT-Regret Beam Search (bw up to 128) =====================
  void run_bidir_beam_search(double deadline_sec) {
    vector<Bitset512> direct_anc_wspt(N), direct_desc_wspt(N);
    for (int r = 0; r < N; ++r) {
      direct_anc_wspt[r].clear();
      direct_desc_wspt[r].clear();
      int u = wspt_order[r];
      for (int p : rev_adj[u]) direct_anc_wspt[r].set(wspt_pos[p]);
      for (int v : adj[u]) direct_desc_wspt[r].set(wspt_pos[v]);
    }

    i128 c_min_128 = 0, pref_o_128 = L0, tot_pin = 0, tot_O = 0;
    for (int r = 0; r < N; ++r) {
      int u = wspt_order[r];
      c_min_128 += static_cast<i128>(pin[u]) * pref_o_128 + static_cast<i128>(pout[u]) * O[u];
      pref_o_128 += O[u];
      tot_pin += pin[u];
      tot_O += O[u];
    }

    vector<u64> zobrist(N);
    for (int r = 0; r < N; ++r) zobrist[r] = rng.next_u64();

    double wG = (U_val > 0.0) ? (1.0 / max(1.0, Q_val + G_est)) : 0.0;
    double wE = 0.002 * 0.001;
    double wC = 1.0 / static_cast<double>(B);

    vector<double> best_out_s(N, 0.0), best_in_s(N, 0.0);
    for (int u = 0; u < N; ++u) {
      double mo = 0.0, mi = 0.0;
      for (int v = 0; v < N; ++v) {
        if (u != v && !edge_uv(v, u)) mo = max(mo, static_cast<double>(mat_S(u, v)) * 0.001);
        if (u != v && !edge_uv(u, v)) mi = max(mi, static_cast<double>(mat_S(v, u)) * 0.001);
      }
      best_out_s[u] = mo;
      best_in_s[u] = mi;
    }

    struct BeamCfg {
      bool backward;
      double beta_eff;
      double eta;
      int width;
    };
    BeamCfg cfgs[] = {
        {false, 1.0, 0.15, 128},
        {true,  1.0, 0.15, 128},
        {false, 0.2, 0.20, 128},
        {true,  0.2, 0.20, 128},
        {false, 2.5, 0.05, 96},
        {true,  2.5, 0.05, 96},
        {false, 0.6, 0.35, 96},
        {true,  0.6, 0.35, 96},
    };

    struct BeamState {
      Bitset512 unplaced;
      u64 hash;
      double score;
      i128 regret, rem_pin, rem_O;
      int16_t adj_u;
      int32_t parent;
    };
    struct Cand {
      u64 hash;
      double score;
      i128 regret, rem_pin, rem_O;
      int32_t parent;
      int16_t r;
    };

    int words = (N + 63) >> 6;
    Bitset512 init_unplaced;
    init_unplaced.clear();
    u64 init_hash = 0;
    for (int r = 0; r < N; ++r) {
      init_unplaced.set(r);
      init_hash ^= zobrist[r];
    }

    vector<int> cnt(N);
    vector<int> cand_perm(N);

    for (int s = 0; s < 8 && timer.elapsed() < deadline_sec; ++s) {
      const auto& cfg = cfgs[s];
      int bw = (N > 300) ? ((s < 4) ? 40 : 32) : cfg.width;

      vector<vector<BeamState>> layers(N);
      vector<BeamState> cur_layer;
      cur_layer.push_back({init_unplaced, init_hash, 0.0, 0, tot_pin, tot_O, -1, -1});

      bool ok = true;
      vector<Cand> cands;
      for (int step = 0; step < N; ++step) {
        double lim_t = (step * 5 >= N * 3) ? (deadline_sec + 0.04) : deadline_sec;
        if (timer.elapsed() >= lim_t) { ok = false; break; }
        int k = cfg.backward ? (N - 1 - step) : step;
        cands.clear();
        cands.reserve(cur_layer.size() * 16);

        for (int p_idx = 0; p_idx < static_cast<int>(cur_layer.size()); ++p_idx) {
          const auto& st = cur_layer[p_idx];
          int bound_limit = cfg.backward ? 0 : (N - 1);
          bool hall_ok = true;
          if (!cfg.backward) {
            memset(cnt.data() + k, 0, sizeof(int) * static_cast<size_t>(N - k));
            for (int wi = 0; wi < words; ++wi) {
              u64 m = st.unplaced.w[wi];
              while (m) {
                int b = __builtin_ctzll(m);
                m &= m - 1;
                int dr = prop_r[wspt_order[(wi << 6) + b]];
                if (dr < k) dr = k;
                cnt[dr]++;
              }
            }
            int acc = 0;
            for (int d = k; d < N; ++d) {
              acc += cnt[d];
              int cap = d - k + 1;
              if (acc > cap) { hall_ok = false; break; }
              if (acc == cap && bound_limit == N - 1) bound_limit = d;
            }
          } else {
            memset(cnt.data(), 0, sizeof(int) * static_cast<size_t>(k + 1));
            for (int wi = 0; wi < words; ++wi) {
              u64 m = st.unplaced.w[wi];
              while (m) {
                int b = __builtin_ctzll(m);
                m &= m - 1;
                int dl = prop_l[wspt_order[(wi << 6) + b]];
                if (dl > k) dl = k;
                cnt[dl]++;
              }
            }
            int acc = 0;
            for (int d = k; d >= 0; --d) {
              acc += cnt[d];
              int cap = k - d + 1;
              if (acc > cap) { hall_ok = false; break; }
              if (acc == cap && bound_limit == 0) bound_limit = d;
            }
          }
          if (!hall_ok) continue;

          i128 pref_pin = 0, pref_O = 0, suf_pin = st.rem_pin, suf_O = st.rem_O;
          for (int wi = 0; wi < words; ++wi) {
            u64 m = st.unplaced.w[wi];
            while (m) {
              int b = __builtin_ctzll(m);
              m &= m - 1;
              int r = (wi << 6) + b;
              int u = wspt_order[r];
              suf_pin -= pin[u];
              suf_O -= O[u];

              bool elig = cfg.backward
                              ? (prop_l[u] <= k && k <= prop_r[u] && prop_l[u] >= bound_limit &&
                                 !direct_desc_wspt[r].intersects(st.unplaced))
                              : (prop_l[u] <= k && k <= prop_r[u] && prop_r[u] <= bound_limit &&
                                 !direct_anc_wspt[r].intersects(st.unplaced));
              if (elig) {
                i128 dreg = cfg.backward
                                ? (static_cast<i128>(pin[u]) * suf_O - static_cast<i128>(O[u]) * suf_pin)
                                : (static_cast<i128>(O[u]) * pref_pin - static_cast<i128>(pin[u]) * pref_O);
                i128 new_reg = st.regret + dreg;
                if (c_min_128 + new_reg <= static_cast<i128>(B)) {
                  double g = 0.0, e = 0.0;
                  if (st.adj_u >= 0) {
                    int nu = cfg.backward ? u : st.adj_u;
                    int nv = cfg.backward ? st.adj_u : u;
                    g = static_cast<double>(mat_S(nu, nv)) * 0.001;
                    e = static_cast<double>(mat_R(nu, nv));
                  }
                  double slack = cfg.backward ? static_cast<double>(k - prop_l[u] + 1)
                                              : static_cast<double>(prop_r[u] - k + 1);
                  double edf_b = 1.0 / slack;
                  double look = cfg.backward ? best_in_s[u] : best_out_s[u];
                  double sc = st.score + wG * g - wE * e -
                              cfg.beta_eff * wC * static_cast<double>(dreg) +
                              cfg.eta * (0.001 * edf_b + wG * look) +
                              ((st.adj_u >= 0 && chain_next[cfg.backward ? u : st.adj_u] == (cfg.backward ? st.adj_u : u))
                                   ? (0.0005 + 0.02 * chain_bonus[cfg.backward ? u : st.adj_u]) : 0.0);
                  cands.push_back({st.hash ^ zobrist[r], sc, new_reg,
                                   st.rem_pin - pin[u], st.rem_O - O[u], p_idx, static_cast<int16_t>(r)});
                }
              }
              pref_pin += pin[u];
              pref_O += O[u];
            }
          }
        }

        if (cands.empty()) { ok = false; break; }

        sort(cands.begin(), cands.end(), [](const Cand& a, const Cand& b) {
          if (a.hash != b.hash) return a.hash < b.hash;
          return a.score > b.score;
        });
        int w_idx = 0;
        for (int i = 0; i < static_cast<int>(cands.size()); ++i) {
          if (w_idx == 0 || cands[i].hash != cands[w_idx - 1].hash) cands[w_idx++] = cands[i];
        }
        cands.resize(w_idx);

        if (static_cast<int>(cands.size()) > bw) {
          nth_element(cands.begin(), cands.begin() + bw, cands.end(),
                      [](const Cand& a, const Cand& b) { return a.score > b.score; });
          cands.resize(bw);
        }

        vector<BeamState> nxt_layer;
        nxt_layer.reserve(cands.size());
        for (const auto& c : cands) {
          BeamState ns;
          ns.unplaced = cur_layer[c.parent].unplaced;
          ns.unplaced.reset(c.r);
          ns.hash = c.hash;
          ns.score = c.score;
          ns.regret = c.regret;
          ns.rem_pin = c.rem_pin;
          ns.rem_O = c.rem_O;
          ns.adj_u = static_cast<int16_t>(wspt_order[c.r]);
          ns.parent = c.parent;
          nxt_layer.push_back(ns);
        }
        layers[step] = std::move(nxt_layer);
        cur_layer = layers[step];
      }

      if (ok && !layers[N - 1].empty()) {
        int top_check = min(2, static_cast<int>(layers[N - 1].size()));
        sort(layers[N - 1].begin(), layers[N - 1].end(),
             [](const BeamState& a, const BeamState& b) { return a.score > b.score; });
        for (int t = 0; t < top_check; ++t) {
          int cur = t;
          for (int step = N - 1; step >= 0; --step) {
            int k = cfg.backward ? (N - 1 - step) : step;
            cand_perm[k] = layers[step][cur].adj_u;
            cur = layers[step][cur].parent;
          }
          pi = cand_perm;
          rebuild_aux();
          if (cur_cost <= B) {
            push_tour_pool(pi, compute_points(cur_G_m, cur_E_m, cur_cost));
            record_best();
          }
        }
      }
    }
  }

  bool build_initial(double w_wspt, double w_collab, double w_risk, double w_edf, double w_chain,
                     double noise, vector<int>& out_perm) {
    out_perm.clear();
    out_perm.reserve(N);
    vector<int> indeg(N, 0);
    for (int u = 0; u < N; ++u) for (int v : adj[u]) indeg[v]++;
    vector<int> ready;
    ready.reserve(N);
    for (int u = 0; u < N; ++u) if (indeg[u] == 0) ready.push_back(u);
    vector<uint8_t> used(N, 0);
    int prev_u = -1;

    for (int k = 0; k < N; ++k) {
      for (int u = 0; u < N; ++u) if (!used[u] && prop_r[u] < k) return false;
      int urgent_u = -1, urgent_cnt = 0;
      for (int u : ready) {
        if (prop_l[u] <= k && prop_r[u] == k) { urgent_u = u; urgent_cnt++; }
      }
      if (urgent_cnt > 1) return false;

      int best_u = -1;
      if (urgent_cnt == 1) {
        best_u = urgent_u;
      } else {
        double best_sc = -1e30;
        for (int u : ready) {
          if (prop_l[u] > k || prop_r[u] < k) continue;
          double wspt = static_cast<double>(pin[u]) / max(1.0, static_cast<double>(O[u]));
          double slack = static_cast<double>(prop_r[u] - k + 1);
          double edf_b = 100.0 / slack;
          double g_val = (prev_u >= 0) ? (static_cast<double>(mat_S(prev_u, u)) * 0.001) : 0.0;
          double r_val = (prev_u >= 0) ? (static_cast<double>(mat_R(prev_u, u)) * 0.001) : 0.0;
          double hc_val = 0.0;
          if (prev_u >= 0 && chain_next[prev_u] == u) {
            hc_val += w_chain * (0.5 + 25.0 * chain_bonus[prev_u]);
          } else if (chain_prev[u] >= 0 && !used[chain_prev[u]]) {
            hc_val -= 0.1 * w_chain;
          }
          double sc = w_wspt * wspt + w_collab * g_val - w_risk * r_val + w_edf * edf_b +
                      hc_val + noise * rng.next_double();
          if (sc > best_sc) { best_sc = sc; best_u = u; }
        }
      }
      if (best_u == -1) return false;
      out_perm.push_back(best_u);
      used[best_u] = 1;
      prev_u = best_u;
      for (size_t i = 0; i < ready.size(); ++i) {
        if (ready[i] == best_u) { ready[i] = ready.back(); ready.pop_back(); break; }
      }
      for (int v : adj[best_u]) if (--indeg[v] == 0) ready.push_back(v);
    }
    return static_cast<int>(out_perm.size()) == N;
  }

  // ===================== FAST PRIMITIVES & UNBOUNDED DINKELBACH MOVES =====================
  inline bool can_adj_swap(int k) const {
    int u = pi[k], v = pi[k + 1];
    return (k + 1 <= prop_r[u]) && (k >= prop_l[v]) && !edge_uv(u, v);
  }

  inline void adj_swap_delta(int k, i64& dG_m, i64& dE_m, i128& dCost) const {
    int u = pi[k], v = pi[k + 1];
    dCost = static_cast<i128>(pin[u]) * O[v] - static_cast<i128>(pin[v]) * O[u];
    dG_m = static_cast<i64>(mat_S(v, u)) - mat_S(u, v);
    dE_m = static_cast<i64>(mat_R(v, u)) - mat_R(u, v);
    if (k > 0) {
      int p = pi[k - 1];
      dG_m += static_cast<i64>(mat_S(p, v)) - mat_S(p, u);
      dE_m += static_cast<i64>(mat_R(p, v)) - mat_R(p, u);
    }
    if (k + 2 < N) {
      int nx = pi[k + 2];
      dG_m += static_cast<i64>(mat_S(u, nx)) - mat_S(v, nx);
      dE_m += static_cast<i64>(mat_R(u, nx)) - mat_R(v, nx);
    }
  }

  inline void apply_adj_swap(int k, i64 dG_m, i64 dE_m, i128 dCost) {
    int u = pi[k], v = pi[k + 1];
    pi[k] = v;
    pi[k + 1] = u;
    pos[v] = k;
    pos[u] = k + 1;
    P_O[k + 1] = P_O[k] + O[v];
    P_pin[k + 1] = P_pin[k] + pin[v];
    cur_G_m += dG_m;
    cur_E_m += dE_m;
    cur_cost += dCost;
    refresh_deg_bounds(u);
    refresh_deg_bounds(v);
  }

  inline bool can_swap(int i, int j) const {
    if (i >= j) return false;
    int u = pi[i], v = pi[j];
    if (j < prop_l[u] || j > prop_r[u] || i < prop_l[v] || i > prop_r[v]) return false;
    return (j < min_succ_pos[u]) && (i > max_pred_pos[v]);
  }

  inline void swap_delta(int i, int j, i64& dG_m, i64& dE_m, i128& dCost) const {
    if (j == i + 1) { adj_swap_delta(i, dG_m, dE_m, dCost); return; }
    int u = pi[i], v = pi[j];
    i128 sumO = P_O[j] - P_O[i + 1], sumPin = P_pin[j] - P_pin[i + 1];
    dCost = static_cast<i128>(O[v] - O[u]) * sumPin +
            static_cast<i128>(pin[u] - pin[v]) * sumO +
            static_cast<i128>(pin[u]) * O[v] - static_cast<i128>(pin[v]) * O[u];
    dG_m = 0;
    dE_m = 0;
    if (i > 0) {
      dG_m += static_cast<i64>(mat_S(pi[i - 1], v)) - mat_S(pi[i - 1], u);
      dE_m += static_cast<i64>(mat_R(pi[i - 1], v)) - mat_R(pi[i - 1], u);
    }
    dG_m += static_cast<i64>(mat_S(v, pi[i + 1])) - mat_S(u, pi[i + 1]) +
            static_cast<i64>(mat_S(pi[j - 1], u)) - mat_S(pi[j - 1], v);
    dE_m += static_cast<i64>(mat_R(v, pi[i + 1])) - mat_R(u, pi[i + 1]) +
            static_cast<i64>(mat_R(pi[j - 1], u)) - mat_R(pi[j - 1], v);
    if (j + 1 < N) {
      dG_m += static_cast<i64>(mat_S(u, pi[j + 1])) - mat_S(v, pi[j + 1]);
      dE_m += static_cast<i64>(mat_R(u, pi[j + 1])) - mat_R(v, pi[j + 1]);
    }
  }

  inline void apply_swap(int i, int j, i64 dG_m, i64 dE_m, i128 dCost) {
    int u = pi[i], v = pi[j];
    pi[i] = v;
    pi[j] = u;
    update_prefix_range(i, j);
    cur_G_m += dG_m;
    cur_E_m += dE_m;
    cur_cost += dCost;
    refresh_deg_bounds(u);
    refresh_deg_bounds(v);
  }

  bool can_shift(int i, int j) const {
    if (i == j) return false;
    int u = pi[i];
    if (j < prop_l[u] || j > prop_r[u]) return false;
    if (j > i) {
      if (j >= min_succ_pos[u]) return false;
      for (int k = i + 1; k <= j; ++k) if (k - 1 < prop_l[pi[k]]) return false;
    } else {
      if (j <= max_pred_pos[u]) return false;
      for (int k = j; k < i; ++k) if (k + 1 > prop_r[pi[k]]) return false;
    }
    return true;
  }

  inline void shift_delta(int i, int j, i64& dG_m, i64& dE_m, i128& dCost) const {
    int u = pi[i];
    dG_m = 0;
    dE_m = 0;
    if (j > i) {
      i128 sumO = P_O[j + 1] - P_O[i + 1], sumPin = P_pin[j + 1] - P_pin[i + 1];
      dCost = static_cast<i128>(pin[u]) * sumO - static_cast<i128>(O[u]) * sumPin;
      if (i > 0) {
        dG_m += static_cast<i64>(mat_S(pi[i - 1], pi[i + 1])) - mat_S(pi[i - 1], u);
        dE_m += static_cast<i64>(mat_R(pi[i - 1], pi[i + 1])) - mat_R(pi[i - 1], u);
      }
      dG_m += static_cast<i64>(mat_S(pi[j], u)) - mat_S(u, pi[i + 1]);
      dE_m += static_cast<i64>(mat_R(pi[j], u)) - mat_R(u, pi[i + 1]);
      if (j + 1 < N) {
        dG_m += static_cast<i64>(mat_S(u, pi[j + 1])) - mat_S(pi[j], pi[j + 1]);
        dE_m += static_cast<i64>(mat_R(u, pi[j + 1])) - mat_R(pi[j], pi[j + 1]);
      }
    } else {
      i128 sumO = P_O[i] - P_O[j], sumPin = P_pin[i] - P_pin[j];
      dCost = static_cast<i128>(O[u]) * sumPin - static_cast<i128>(pin[u]) * sumO;
      dG_m -= mat_S(pi[i - 1], u);
      dE_m -= mat_R(pi[i - 1], u);
      if (i + 1 < N) {
        dG_m += static_cast<i64>(mat_S(pi[i - 1], pi[i + 1])) - mat_S(u, pi[i + 1]);
        dE_m += static_cast<i64>(mat_R(pi[i - 1], pi[i + 1])) - mat_R(u, pi[i + 1]);
      }
      if (j > 0) {
        dG_m += static_cast<i64>(mat_S(pi[j - 1], u)) - mat_S(pi[j - 1], pi[j]);
        dE_m += static_cast<i64>(mat_R(pi[j - 1], u)) - mat_R(pi[j - 1], pi[j]);
      }
      dG_m += mat_S(u, pi[j]);
      dE_m += mat_R(u, pi[j]);
    }
  }

  inline void apply_shift(int i, int j, i64 dG_m, i64 dE_m, i128 dCost) {
    int u = pi[i];
    int lo = min(i, j), hi = max(i, j);
    if (j > i) {
      for (int k = i; k < j; ++k) pi[k] = pi[k + 1];
    } else {
      for (int k = i; k > j; --k) pi[k] = pi[k - 1];
    }
    pi[j] = u;
    update_prefix_range(lo, hi);
    cur_G_m += dG_m;
    cur_E_m += dE_m;
    cur_cost += dCost;
    for (int k = lo; k <= hi; ++k) refresh_deg_bounds(pi[k]);
  }

  bool can_block_shift(int i, int L, int j) const {
    if (i == j || i + L > N || j < 0 || j + L > N) return false;
    for (int t = 0; t < L; ++t) {
      int np = j + t;
      if (np < prop_l[pi[i + t]] || np > prop_r[pi[i + t]]) return false;
    }
    if (j > i) {
      int end_k = j + L - 1;
      for (int k = i + L; k <= end_k; ++k) {
        int w = pi[k];
        if (k - L < prop_l[w]) return false;
        for (int t = 0; t < L; ++t) if (edge_uv(pi[i + t], w)) return false;
      }
    } else {
      for (int k = j; k < i; ++k) {
        int w = pi[k];
        if (k + L > prop_r[w]) return false;
        for (int t = 0; t < L; ++t) if (edge_uv(w, pi[i + t])) return false;
      }
    }
    return true;
  }

  inline void block_shift_delta(int i, int L, int j, i64& dG_m, i64& dE_m, i128& dCost) const {
    i128 blkO = P_O[i + L] - P_O[i], blkPin = P_pin[i + L] - P_pin[i];
    int first_u = pi[i], last_u = pi[i + L - 1];
    dG_m = 0;
    dE_m = 0;
    if (j > i) {
      int end_k = j + L - 1;
      i128 midO = P_O[end_k + 1] - P_O[i + L], midPin = P_pin[end_k + 1] - P_pin[i + L];
      dCost = blkPin * midO - blkO * midPin;
      if (i > 0) {
        dG_m += static_cast<i64>(mat_S(pi[i - 1], pi[i + L])) - mat_S(pi[i - 1], first_u);
        dE_m += static_cast<i64>(mat_R(pi[i - 1], pi[i + L])) - mat_R(pi[i - 1], first_u);
      }
      dG_m += static_cast<i64>(mat_S(pi[end_k], first_u)) - mat_S(last_u, pi[i + L]);
      dE_m += static_cast<i64>(mat_R(pi[end_k], first_u)) - mat_R(last_u, pi[i + L]);
      if (end_k + 1 < N) {
        dG_m += static_cast<i64>(mat_S(last_u, pi[end_k + 1])) - mat_S(pi[end_k], pi[end_k + 1]);
        dE_m += static_cast<i64>(mat_R(last_u, pi[end_k + 1])) - mat_R(pi[end_k], pi[end_k + 1]);
      }
    } else {
      i128 midO = P_O[i] - P_O[j], midPin = P_pin[i] - P_pin[j];
      dCost = blkO * midPin - blkPin * midO;
      dG_m -= mat_S(pi[i - 1], first_u);
      dE_m -= mat_R(pi[i - 1], first_u);
      if (i + L < N) {
        dG_m += static_cast<i64>(mat_S(pi[i - 1], pi[i + L])) - mat_S(last_u, pi[i + L]);
        dE_m += static_cast<i64>(mat_R(pi[i - 1], pi[i + L])) - mat_R(last_u, pi[i + L]);
      }
      if (j > 0) {
        dG_m += static_cast<i64>(mat_S(pi[j - 1], first_u)) - mat_S(pi[j - 1], pi[j]);
        dE_m += static_cast<i64>(mat_R(pi[j - 1], first_u)) - mat_R(pi[j - 1], pi[j]);
      }
      dG_m += mat_S(last_u, pi[j]);
      dE_m += mat_R(last_u, pi[j]);
    }
  }

  void apply_block_shift(int i, int L, int j, i64 dG_m, i64 dE_m, i128 dCost) {
    vector<int> buf(pi.begin() + i, pi.begin() + i + L);
    int lo = min(i, j), hi = max(i + L - 1, j + L - 1);
    if (j > i) {
      int sh = j - i;
      for (int k = 0; k < sh; ++k) pi[i + k] = pi[i + L + k];
    } else {
      int sh = i - j;
      for (int k = sh - 1; k >= 0; --k) pi[j + L + k] = pi[j + k];
    }
    for (int t = 0; t < L; ++t) pi[j + t] = buf[t];
    update_prefix_range(lo, hi);
    cur_G_m += dG_m;
    cur_E_m += dE_m;
    cur_cost += dCost;
    for (int k = lo; k <= hi; ++k) refresh_deg_bounds(pi[k]);
  }

  inline i64 shift_pen_delta(int i, int j) const {
    int u = pi[i];
    i64 dp = 0;
    if (j > i) {
      if (i > 0) dp += static_cast<i64>(mat_pen(pi[i - 1], pi[i + 1])) - mat_pen(pi[i - 1], u);
      dp += static_cast<i64>(mat_pen(pi[j], u)) - mat_pen(u, pi[i + 1]);
      if (j + 1 < N) dp += static_cast<i64>(mat_pen(u, pi[j + 1])) - mat_pen(pi[j], pi[j + 1]);
    } else {
      dp -= mat_pen(pi[i - 1], u);
      if (i + 1 < N) dp += static_cast<i64>(mat_pen(pi[i - 1], pi[i + 1])) - mat_pen(u, pi[i + 1]);
      if (j > 0) dp += static_cast<i64>(mat_pen(pi[j - 1], u)) - mat_pen(pi[j - 1], pi[j]);
      dp += mat_pen(u, pi[j]);
    }
    return dp;
  }

  inline i64 block_shift_pen_delta(int i, int L, int j) const {
    int first_u = pi[i], last_u = pi[i + L - 1];
    i64 dp = 0;
    if (j > i) {
      int end_k = j + L - 1;
      if (i > 0) dp += static_cast<i64>(mat_pen(pi[i - 1], pi[i + L])) - mat_pen(pi[i - 1], first_u);
      dp += static_cast<i64>(mat_pen(pi[end_k], first_u)) - mat_pen(last_u, pi[i + L]);
      if (end_k + 1 < N) dp += static_cast<i64>(mat_pen(last_u, pi[end_k + 1])) - mat_pen(pi[end_k], pi[end_k + 1]);
    } else {
      dp -= mat_pen(pi[i - 1], first_u);
      if (i + L < N) dp += static_cast<i64>(mat_pen(pi[i - 1], pi[i + L])) - mat_pen(last_u, pi[i + L]);
      if (j > 0) dp += static_cast<i64>(mat_pen(pi[j - 1], first_u)) - mat_pen(pi[j - 1], pi[j]);
      dp += mat_pen(last_u, pi[j]);
    }
    return dp;
  }

  // Unbounded Dinkelbach Block Relocate (L = 1..N/2, full [lo, hi], symmetry-pruned + GLS-capable)
  bool unbounded_block_reloc(double cost_mult, bool allow_over, double deadline_sec,
                             int max_passes = 3, double gls_alpha = 0.0,
                             int max_L_lim = 0, int max_jump_lim = 0) {
    if (N < 3) return false;
    bool any_global = false;
    double wC = cost_mult / static_cast<double>(B);
    bool exact_mode = (cost_mult == 1.0 && !allow_over && gls_alpha == 0.0);
    bool no_dag = (M == 0);
    int cap_L = (max_L_lim > 0) ? min(max_L_lim, N - 1) : (N / 2);

    for (int pass = 0; pass < max_passes && timer.elapsed() < deadline_sec; ++pass) {
      refresh_W_edge(static_cast<double>(cur_G_m) * 0.001);
      bool imp = false;
      for (int i = 0; i < N && timer.elapsed() < deadline_sec; ++i) {
        double best_lin = 1e-11;
        int bL = -1, bj = -1;
        Bitset512 B_bs;
        B_bs.clear();
        int max_sr = N, max_sl = N, lim_L = min(cap_L, N - i);

        for (int L = 1; L <= lim_L; ++L) {
          int ue = pi[i + L - 1];
          if (!no_dag) B_bs.set(ue);
          max_sr = min(max_sr, prop_r[ue] - (i + L - 1));
          max_sl = min(max_sl, (i + L - 1) - prop_l[ue]);
          if (max_sr <= 0 && max_sl <= 0) break;

          i128 blkO = P_O[i + L] - P_O[i], blkPin = P_pin[i + L] - P_pin[i];
          int fu = pi[i], lu = ue;
          double base_r = (i + L < N) ? (-mat_W(lu, pi[i + L])) : 0.0;
          if (i > 0 && i + L < N) base_r += mat_W(pi[i - 1], pi[i + L]) - mat_W(pi[i - 1], fu);

          if (max_sr > 0 && i + L < N) {
            int jlim = (max_jump_lim > 0) ? min(max_jump_lim, max_sr) : max_sr;
            int mp = min(N - 1, i + L + jlim - 1);
            int p_start = (max_L_lim > 0) ? (i + L) : min(mp + 1, i + 2 * L - 1);
            if (!no_dag && p_start > i + L) {
              bool blk_dag = false;
              for (int q = i + L; q < p_start; ++q) {
                int wq = pi[q];
                if (q - L < prop_l[wq] || anc_bs[wq].intersects(B_bs)) { blk_dag = true; break; }
              }
              if (blk_dag) p_start = mp + 1;
            }
            for (int p = p_start; p <= mp; ++p) {
              int w = pi[p];
              if (p - L < prop_l[w] || (!no_dag && anc_bs[w].intersects(B_bs))) break;
              i128 midO = P_O[p + 1] - P_O[i + L], midPin = P_pin[p + 1] - P_pin[i + L];
              i128 dC = blkPin * midO - blkO * midPin;
              if (!allow_over && cur_cost + dC > B) continue;
              if (allow_over && cur_cost > B && cost_mult >= 8.0 && dC >= 0) continue;
              double d_edge = base_r + mat_W(w, fu) + ((p + 1 < N) ? (mat_W(lu, pi[p + 1]) - mat_W(w, pi[p + 1])) : 0.0);
              double d_lin = d_edge - wC * static_cast<double>(dC);
              if (gls_alpha > 0.0) d_lin -= gls_alpha * static_cast<double>(block_shift_pen_delta(i, L, p - L + 1));
              if (d_lin > best_lin) { best_lin = d_lin; bL = L; bj = p - L + 1; }
            }
          }

          if (max_sl > 0 && i > 0) {
            int jlim = (max_jump_lim > 0) ? min(max_jump_lim, max_sl) : max_sl;
            int mp = max(0, i - jlim);
            int p_start = (max_L_lim > 0 || L == 1) ? (i - 1) : (i - L - 1);
            if (!no_dag && p_start < i - 1 && p_start >= mp) {
              bool blk_dag = false;
              for (int q = i - 1; q > p_start; --q) {
                int wq = pi[q];
                if (q + L > prop_r[wq] || desc_bs[wq].intersects(B_bs)) { blk_dag = true; break; }
              }
              if (blk_dag) p_start = mp - 1;
            }
            double base_l = -mat_W(pi[i - 1], fu);
            if (i + L < N) base_l += mat_W(pi[i - 1], pi[i + L]) - mat_W(lu, pi[i + L]);
            for (int p = p_start; p >= mp; --p) {
              int w = pi[p];
              if (p + L > prop_r[w] || (!no_dag && desc_bs[w].intersects(B_bs))) break;
              i128 midO = P_O[i] - P_O[p], midPin = P_pin[i] - P_pin[p];
              i128 dC = blkO * midPin - blkPin * midO;
              if (!allow_over && cur_cost + dC > B) continue;
              if (allow_over && cur_cost > B && cost_mult >= 8.0 && dC >= 0) continue;
              double d_edge = base_l + mat_W(lu, w) + ((p > 0) ? (mat_W(pi[p - 1], fu) - mat_W(pi[p - 1], w)) : 0.0);
              double d_lin = d_edge - wC * static_cast<double>(dC);
              if (gls_alpha > 0.0) d_lin -= gls_alpha * static_cast<double>(block_shift_pen_delta(i, L, p));
              if (d_lin > best_lin) { best_lin = d_lin; bL = L; bj = p; }
            }
          }
        }

        if (bL != -1) {
          i64 dG = 0, dE = 0;
          i128 dC = 0;
          block_shift_delta(i, bL, bj, dG, dE, dC);
          if (!exact_mode || cur_cost > B || compute_points(cur_G_m + dG, cur_E_m + dE, cur_cost + dC) > compute_points(cur_G_m, cur_E_m, cur_cost) + 1e-12) {
            apply_block_shift(i, bL, bj, dG, dE, dC);
            record_best();
            imp = true;
            any_global = true;
          }
        }
      }
      if (!imp) break;
    }
    return any_global;
  }

  // O(1)-incremental-DAG Non-Adjacent 2-Block Swap: (A, B, C, D, E) -> (A, D, C, B, E) for |B|,|D| <= 8
  bool nonadj_block_swap(double deadline_sec, int max_L = 8, int max_span = 110) {
    if (N < 4) return false;
    bool any_global = false;
    double wC = 1.0 / static_cast<double>(B);

    for (int pass = 0; pass < 2 && timer.elapsed() < deadline_sec; ++pass) {
      refresh_W_edge(static_cast<double>(cur_G_m) * 0.001);
      bool imp = false;
      for (int i = 0; i < N && timer.elapsed() < deadline_sec; ++i) {
        double cur_pts = compute_points(cur_G_m, cur_E_m, cur_cost);
        double best_lin = 1e-11;
        int bL1 = -1, bL2 = -1, bj = -1;

        for (int L1 = 1; L1 <= min(max_L, N - i - 2); ++L1) {
          Bitset512 B_bs, B_desc;
          B_bs.clear();
          B_desc.clear();
          int min_B_sr = N;
          for (int t = 0; t < L1; ++t) {
            int u = pi[i + t];
            B_bs.set(u);
            B_desc.or_with(desc_bs[u]);
            min_B_sr = min(min_B_sr, prop_r[u] - (i + t));
          }
          if (min_B_sr < 2) break;

          i128 O_B = P_O[i + L1] - P_O[i], p_B = P_pin[i + L1] - P_pin[i];
          int Bf = pi[i], Bl = pi[i + L1 - 1], Cf = pi[i + L1];

          Bitset512 BC_desc = B_desc;
          BC_desc.or_with(desc_bs[Cf]);
          if (B_desc.test(Cf)) continue;

          int min_C_sl = (i + L1) - prop_l[Cf];
          int min_C_sr = prop_r[Cf] - (i + L1);

          int max_j = min(N - 1, i + L1 + min(max_span, min_B_sr - 1));
          for (int j = i + L1 + 1; j <= max_j; ++j) {
            int Cl = pi[j - 1];
            int lenC = j - (i + L1);
            int max_L2_b = min(max_L, min(N - j, min_B_sr - lenC));
            if (max_L2_b < 1) break;

            if (L1 - 1 > min_C_sl && max_L2_b < L1 - min_C_sl) {
              // C cannot shift left enough unless L2 compensates; check below
            }

            i128 O_C = P_O[j] - P_O[i + L1], p_C = P_pin[j] - P_pin[i + L1];
            for (int L2 = 1; L2 <= max_L2_b; ++L2) {
              int wd = pi[j + L2 - 1];
              if (i + L2 - 1 < prop_l[wd] || BC_desc.test(wd)) break;
              int shiftC = L2 - L1;
              if (shiftC > min_C_sr || -shiftC > min_C_sl) continue;

              i128 O_D = P_O[j + L2] - P_O[j], p_D = P_pin[j + L2] - P_pin[j];
              i128 dC = (p_C * O_D + p_B * (O_D + O_C)) - (p_C * O_B + p_D * (O_B + O_C));
              if (cur_cost + dC > B) continue;

              int Df = pi[j], Dl = wd;
              double d_edge = mat_W(Dl, Cf) - mat_W(Bl, Cf) + mat_W(Cl, Bf) - mat_W(Cl, Df);
              if (i > 0) d_edge += mat_W(pi[i - 1], Df) - mat_W(pi[i - 1], Bf);
              if (j + L2 < N) d_edge += mat_W(Bl, pi[j + L2]) - mat_W(Dl, pi[j + L2]);
              double d_lin = d_edge - wC * static_cast<double>(dC);
              if (d_lin > best_lin) {
                i64 dG = 0, dE = 0;
                if (i > 0) { dG += mat_S(pi[i - 1], Df) - mat_S(pi[i - 1], Bf); dE += mat_R(pi[i - 1], Df) - mat_R(pi[i - 1], Bf); }
                dG += mat_S(Dl, Cf) - mat_S(Bl, Cf) + mat_S(Cl, Bf) - mat_S(Cl, Df);
                dE += mat_R(Dl, Cf) - mat_R(Bl, Cf) + mat_R(Cl, Bf) - mat_R(Cl, Df);
                if (j + L2 < N) { dG += mat_S(Bl, pi[j + L2]) - mat_S(Dl, pi[j + L2]); dE += mat_R(Bl, pi[j + L2]) - mat_R(Dl, pi[j + L2]); }
                double np = compute_points(cur_G_m + dG, cur_E_m + dE, cur_cost + dC);
                if (np > cur_pts + 1e-12) {
                  cur_pts = np; best_lin = d_lin; bL1 = L1; bL2 = L2; bj = j;
                }
              }
            }

            // Advance C by pi[j]
            int wnext = pi[j];
            if (B_desc.test(wnext)) break;
            BC_desc.or_with(desc_bs[wnext]);
            min_C_sl = min(min_C_sl, j - prop_l[wnext]);
            min_C_sr = min(min_C_sr, prop_r[wnext] - j);
          }
        }

        if (bj != -1) {
          vector<int> segD(pi.begin() + bj, pi.begin() + bj + bL2);
          vector<int> segC(pi.begin() + i + bL1, pi.begin() + bj);
          vector<int> segB(pi.begin() + i, pi.begin() + i + bL1);
          int idx = i;
          for (int x : segD) pi[idx++] = x;
          for (int x : segC) pi[idx++] = x;
          for (int x : segB) pi[idx++] = x;
          rebuild_aux();
          record_best();
          imp = true;
          any_global = true;
        }
      }
      if (!imp) break;
    }
    return any_global;
  }

  // ===================== TRUE DIRECTED EAX (Edge-Assembly Crossover) =====================
  bool eax_crossover(const vector<int>& A, const vector<int>& B_perm, int mode, double deadline_sec) {
    if (N < 6 || static_cast<int>(A.size()) != N || static_cast<int>(B_perm.size()) != N) return false;
    if (timer.elapsed() >= deadline_sec) return false;
    const int n = N + 1;
    vector<int> nxtA(n), nxtB(n), prvB(n);
    for (int k = 0; k + 1 < N; ++k) {
      nxtA[A[k]] = A[k + 1];
      nxtB[B_perm[k]] = B_perm[k + 1];
      prvB[B_perm[k + 1]] = B_perm[k];
    }
    nxtA[A[N - 1]] = N; nxtA[N] = A[0];
    nxtB[B_perm[N - 1]] = N; nxtB[N] = B_perm[0];
    prvB[B_perm[0]] = N; prvB[N] = B_perm[N - 1];

    // Orbits of f(x) = prvB[nxtA[x]] give exact AB-cycles!
    vector<uint8_t> vis(n, 0);
    vector<vector<int>> ab_cycles;
    vector<double> ab_gain;
    refresh_W_edge(static_cast<double>(best_G_m) * 0.001);

    auto w_ab = [&](int u, int v) -> double {
      if (u == N || v == N) return 0.0;
      return mat_W(u, v);
    };

    for (int x = 0; x < n; ++x) {
      if (vis[x]) continue;
      vector<int> orb;
      int cur = x;
      while (!vis[cur]) {
        vis[cur] = 1;
        orb.push_back(cur);
        cur = prvB[nxtA[cur]];
      }
      if (orb.size() >= 2) {
        double dg = 0.0;
        for (int u : orb) dg += w_ab(u, nxtB[u]) - w_ab(u, nxtA[u]);
        ab_cycles.push_back(std::move(orb));
        ab_gain.push_back(dg);
      }
    }
    if (ab_cycles.empty()) return false;

    vector<int> nxt = nxtA;
    int K_ab = static_cast<int>(ab_cycles.size());
    if (mode == 0) {
      // Single highest-gain AB-cycle
      int best_idx = 0;
      for (int i = 1; i < K_ab; ++i) if (ab_gain[i] > ab_gain[best_idx]) best_idx = i;
      for (int u : ab_cycles[best_idx]) nxt[u] = nxtB[u];
    } else if (mode == 1) {
      // All positive-gain AB-cycles
      int picked = 0;
      for (int i = 0; i < K_ab; ++i) {
        if (ab_gain[i] > 0.0) {
          for (int u : ab_cycles[i]) nxt[u] = nxtB[u];
          picked++;
        }
      }
      if (picked == 0) {
        int r = rng.next_int(0, K_ab - 1);
        for (int u : ab_cycles[r]) nxt[u] = nxtB[u];
      }
    } else {
      // Random subset (~40%) of AB-cycles
      int picked = 0;
      for (int i = 0; i < K_ab; ++i) {
        if (rng.next_double() < 0.42) {
          for (int u : ab_cycles[i]) nxt[u] = nxtB[u];
          picked++;
        }
      }
      if (picked == 0) {
        int r = rng.next_int(0, K_ab - 1);
        for (int u : ab_cycles[r]) nxt[u] = nxtB[u];
      }
    }

    // Build cost matrix for Karp-Steele cycle patching
    const double INF = 1e15;
    vector<double> cost_mat(static_cast<size_t>(n) * n, INF);
    double wC = 1.0 / static_cast<double>(B);
    for (int i = 0; i < N; ++i) {
      double* row = &cost_mat[static_cast<size_t>(i) * n];
      for (int j = 0; j < N; ++j) {
        if (i == j || desc_bs[j].test(i) || desc_bs[i].intersects(anc_bs[j])) continue;
        if (prop_l[i] + 1 > prop_r[j] || prop_r[i] + 1 < prop_l[j]) continue;
        i128 inv = (static_cast<i128>(pin[j]) * O[i] > static_cast<i128>(pin[i]) * O[j])
                       ? (static_cast<i128>(pin[j]) * O[i] - static_cast<i128>(pin[i]) * O[j])
                       : 0;
        row[j] = -(mat_W(i, j) - 0.5 * wC * static_cast<double>(inv));
      }
      row[N] = (prop_r[i] == N - 1 && desc_bs[i].none()) ? 0.0 : 1e6;
    }
    for (int j = 0; j < N; ++j) {
      cost_mat[static_cast<size_t>(N) * n + j] = (prop_l[j] == 0 && anc_bs[j].none()) ? 0.0 : 1e6;
    }

    vector<int> hcnt(N), cand;
    karp_steele_to_perm(nxt, cost_mat, n,
                        (U_val > 0.0) ? (0.001 / max(1e-6, Q_val + static_cast<double>(best_G_m) * 0.001)) : 0.0,
                        0.002 * 0.001, hcnt, cand);
    if (static_cast<int>(cand.size()) != N) return false;

    double prev_best = best_points;
    vector<int> saved = pi;
    pi = std::move(cand);
    rebuild_aux();
    if (cur_cost > B) {
      double cms[] = {2.5, 10.0, 50.0};
      for (double cm : cms) {
        unbounded_block_reloc(cm, true, min(deadline_sec, timer.elapsed() + 0.025), 1);
        if (cur_cost <= B) break;
      }
      if (cur_cost > B) repair_budget(0.015);
    }
    if (cur_cost <= B) {
      unbounded_block_reloc(1.0, false, min(deadline_sec, timer.elapsed() + 0.03), 1);
      local_polish(2, deadline_sec);
      record_best();
      if (best_points > prev_best + 1e-12) return true;
    }
    pi = std::move(saved);
    rebuild_aux();
    return false;
  }

  // ===================== DYNASEARCH: Exact O(N^2) Non-Overlapping Move-Chain DP =====================
  struct DynaMove {
    int16_t i, j;
    uint8_t kind;
    uint8_t param;
    uint32_t packed;
    int16_t first_u, last_u;
    i64 dG, dE, dPen;
    i128 dCost;
    double base_val;
  };

  struct DynaState {
    double score;
    i64 dG, dE, dPen;
    i128 dCost;
    int16_t last_u;
    int16_t prev_k;
    int8_t prev_slot;
    int32_t move_idx;
  };

  bool dynasearch_polish(int max_passes = 4, double deadline_sec = 3.83,
                         bool gls_mode = false, double gls_alpha = 0.0,
                         bool repair_mode = false) {
    if (N < 2) return false;
    bool any_global = false;
    vector<DynaMove> moves;
    vector<vector<int>> bwd_idx(N);
    vector<int> start_beg(N), start_end(N);
    vector<double> max_in(N), min_in(N), max_out(N), min_out(N);
    vector<i64> PS(N, 0), PR(N, 0), PPen(N, 0);
    vector<DynaState> dp((N + 1) * 7);
    vector<int> dp_cnt(N + 1, 0);

    for (int pass = 0; pass < max_passes && timer.elapsed() < deadline_sec; ++pass) {
      if (!repair_mode && cur_cost > B) break;
      double wG = (U_val > 0.0) ? (0.001 / max(1e-6, static_cast<double>(Q_sum_m + cur_G_m) * 0.001)) : 0.0;
      double wE = 0.002 * 0.001;
      double wC = 1.0 / static_cast<double>(B);

      auto ev = [&](int u, int v) -> double {
        double val = wG * static_cast<double>(mat_S(u, v)) - wE * static_cast<double>(mat_R(u, v));
        if (gls_mode) val -= gls_alpha * static_cast<double>(mat_pen(u, v));
        return val;
      };

      for (int u = 0; u < N; ++u) {
        double mxi = -1e18, mni = 1e18, mxo = -1e18, mno = 1e18;
        for (int p = 0; p < N; ++p) {
          if (p == u) continue;
          double v1 = ev(p, u);
          if (v1 > mxi) mxi = v1;
          if (v1 < mni) mni = v1;
          double v2 = ev(u, p);
          if (v2 > mxo) mxo = v2;
          if (v2 < mno) mno = v2;
        }
        max_in[u] = mxi;
        min_in[u] = mni;
        max_out[u] = mxo;
        min_out[u] = mno;
      }

      PS[0] = PR[0] = PPen[0] = 0;
      for (int t = 0; t + 1 < N; ++t) {
        PS[t + 1] = PS[t] + mat_S(pi[t], pi[t + 1]);
        PR[t + 1] = PR[t] + mat_R(pi[t], pi[t + 1]);
        PPen[t + 1] = PPen[t] + (gls_mode ? mat_pen(pi[t], pi[t + 1]) : 0);
      }

      moves.clear();
      moves.reserve(min(N * 120, 60000));
      for (int i = 0; i < N; ++i) bwd_idx[i].clear();

      vector<DynaMove> bwd_pool;
      bwd_pool.reserve(min(N * 40, 20000));
      for (int j = 2; j < N; ++j) {
        if ((j & 63) == 0 && timer.elapsed() >= deadline_sec) return any_global;
        int v = pi[j];
        int lo = max(prop_l[v], max_pred_pos[v] + 1);
        for (int i = j - 1; i >= lo; --i) {
          if (i + 1 > prop_r[pi[i]]) break;
          if (i <= j - 2 && j >= prop_l[v]) {
            i128 sumO = P_O[j] - P_O[i], sumPin = P_pin[j] - P_pin[i];
            i128 dC = static_cast<i128>(O[v]) * sumPin - static_cast<i128>(pin[v]) * sumO;
            i64 dG = static_cast<i64>(mat_S(v, pi[i])) - mat_S(pi[j - 1], v);
            i64 dE = static_cast<i64>(mat_R(v, pi[i])) - mat_R(pi[j - 1], v);
            i64 dP = gls_mode ? (static_cast<i64>(mat_pen(v, pi[i])) - mat_pen(pi[j - 1], v)) : 0;
            double bval = wG * dG - wE * dE - wC * static_cast<double>(dC) - (gls_mode ? gls_alpha * dP : 0.0);
            double ub = bval + (max_in[v] - min_in[pi[i]]) + (max_out[pi[j - 1]] - min_out[v]);
            if (ub > 1e-12 || (dC < 0 && (j - i <= 80 || bval + 0.03 > 0.0))) {
              int idx = static_cast<int>(bwd_pool.size());
              bwd_pool.push_back({static_cast<int16_t>(i), static_cast<int16_t>(j), 2, 0, 0,
                                  static_cast<int16_t>(v), static_cast<int16_t>(pi[j - 1]),
                                  dG, dE, dP, dC, bval});
              bwd_idx[i].push_back(idx);
            }
          }
        }
      }

      struct KSlot {
        bool valid;
        uint32_t packed;
        i64 dG, dE, dPen;
        i128 dCost;
        double s0, s2;
      };
      KSlot kslots[36][2];

      for (int i = 0; i < N - 1; ++i) {
        if ((i & 31) == 0 && timer.elapsed() >= deadline_sec) {
          moves.clear();
          break;
        }
        start_beg[i] = static_cast<int>(moves.size());
        int u = pi[i];

        if (can_adj_swap(i)) {
          int v = pi[i + 1];
          i128 dC = static_cast<i128>(pin[u]) * O[v] - static_cast<i128>(pin[v]) * O[u];
          i64 dG = static_cast<i64>(mat_S(v, u)) - mat_S(u, v);
          i64 dE = static_cast<i64>(mat_R(v, u)) - mat_R(u, v);
          i64 dP = gls_mode ? (static_cast<i64>(mat_pen(v, u)) - mat_pen(u, v)) : 0;
          double bval = wG * dG - wE * dE - wC * static_cast<double>(dC) - (gls_mode ? gls_alpha * dP : 0.0);
          moves.push_back({static_cast<int16_t>(i), static_cast<int16_t>(i + 1), 0, 0, 0,
                           static_cast<int16_t>(v), static_cast<int16_t>(u), dG, dE, dP, dC, bval});
        }

        int lim_swap = min(N - 1, min_succ_pos[u] - 1);
        for (int j = i + 2; j <= lim_swap; ++j) {
          int v = pi[j];
          if (j < prop_l[u] || j > prop_r[u] || i < prop_l[v] || i > prop_r[v] || i <= max_pred_pos[v]) continue;
          i128 sumO = P_O[j] - P_O[i + 1], sumPin = P_pin[j] - P_pin[i + 1];
          i128 dC = static_cast<i128>(O[v] - O[u]) * sumPin +
                    static_cast<i128>(pin[u] - pin[v]) * sumO +
                    static_cast<i128>(pin[u]) * O[v] - static_cast<i128>(pin[v]) * O[u];
          i64 dG = static_cast<i64>(mat_S(v, pi[i + 1])) - mat_S(u, pi[i + 1]) +
                   static_cast<i64>(mat_S(pi[j - 1], u)) - mat_S(pi[j - 1], v);
          i64 dE = static_cast<i64>(mat_R(v, pi[i + 1])) - mat_R(u, pi[i + 1]) +
                   static_cast<i64>(mat_R(pi[j - 1], u)) - mat_R(pi[j - 1], v);
          i64 dP = gls_mode ? (static_cast<i64>(mat_pen(v, pi[i + 1])) - mat_pen(u, pi[i + 1]) +
                               static_cast<i64>(mat_pen(pi[j - 1], u)) - mat_pen(pi[j - 1], v)) : 0;
          double bval = wG * dG - wE * dE - wC * static_cast<double>(dC) - (gls_mode ? gls_alpha * dP : 0.0);
          double ub = bval + (max_in[v] - min_in[u]) + (max_out[u] - min_out[v]);
          if (ub > 1e-12 || (dC < 0 && (j - i <= 80 || bval + 0.03 > 0.0))) {
            moves.push_back({static_cast<int16_t>(i), static_cast<int16_t>(j), 0, 0, 0,
                             static_cast<int16_t>(v), static_cast<int16_t>(u), dG, dE, dP, dC, bval});
          }
        }

        int hi_sh = min(prop_r[u], min_succ_pos[u] - 1);
        for (int j = i + 1; j <= hi_sh; ++j) {
          if (j - 1 < prop_l[pi[j]]) break;
          if (j >= i + 2 && j >= prop_l[u]) {
            i128 sumO = P_O[j + 1] - P_O[i + 1], sumPin = P_pin[j + 1] - P_pin[i + 1];
            i128 dC = static_cast<i128>(pin[u]) * sumO - static_cast<i128>(O[u]) * sumPin;
            i64 dG = static_cast<i64>(mat_S(pi[j], u)) - mat_S(u, pi[i + 1]);
            i64 dE = static_cast<i64>(mat_R(pi[j], u)) - mat_R(u, pi[i + 1]);
            i64 dP = gls_mode ? (static_cast<i64>(mat_pen(pi[j], u)) - mat_pen(u, pi[i + 1])) : 0;
            double bval = wG * dG - wE * dE - wC * static_cast<double>(dC) - (gls_mode ? gls_alpha * dP : 0.0);
            double ub = bval + (max_in[pi[i + 1]] - min_in[u]) + (max_out[u] - min_out[pi[j]]);
            if (ub > 1e-12 || (dC < 0 && (j - i <= 80 || bval + 0.03 > 0.0))) {
              moves.push_back({static_cast<int16_t>(i), static_cast<int16_t>(j), 1, 0, 0,
                               static_cast<int16_t>(pi[i + 1]), static_cast<int16_t>(u), dG, dE, dP, dC, bval});
            }
          }
        }

        for (int bi : bwd_idx[i]) moves.push_back(bwd_pool[bi]);

        for (int L = 2; L <= 4; ++L) {
          if (i + L + 1 > N) break;
          Bitset512 B_bs;
          B_bs.clear();
          int max_sr = N;
          for (int t = 0; t < L; ++t) {
            int ut = pi[i + t];
            B_bs.set(ut);
            max_sr = min(max_sr, prop_r[ut] - (i + t));
          }
          if (max_sr > 0) {
            int max_j = min(N - 1, min(i + L + max_sr - 1, i + 32));
            i128 blkO = P_O[i + L] - P_O[i], blkPin = P_pin[i + L] - P_pin[i];
            int fu = pi[i], lu = pi[i + L - 1];
            for (int j = i + L; j <= max_j; ++j) {
              int w = pi[j];
              if (j - L < prop_l[w] || anc_bs[w].intersects(B_bs)) break;
              i128 midO = P_O[j + 1] - P_O[i + L], midPin = P_pin[j + 1] - P_pin[i + L];
              i128 dC = blkPin * midO - blkO * midPin;
              i64 dG = static_cast<i64>(mat_S(w, fu)) - mat_S(lu, pi[i + L]);
              i64 dE = static_cast<i64>(mat_R(w, fu)) - mat_R(lu, pi[i + L]);
              i64 dP = gls_mode ? (static_cast<i64>(mat_pen(w, fu)) - mat_pen(lu, pi[i + L])) : 0;
              double bval = wG * dG - wE * dE - wC * static_cast<double>(dC) - (gls_mode ? gls_alpha * dP : 0.0);
              double ub = bval + (max_in[pi[i + L]] - min_in[fu]) + (max_out[lu] - min_out[w]);
              if (ub > 1e-12 || dC < 0) {
                moves.push_back({static_cast<int16_t>(i), static_cast<int16_t>(j), 4, static_cast<uint8_t>(L), 0,
                                 static_cast<int16_t>(pi[i + L]), static_cast<int16_t>(lu), dG, dE, dP, dC, bval});
              }
            }
          }
          int max_j_bwd = min(N - 1, i + 32);
          for (int j = i + L; j <= max_j_bwd; ++j) {
            int bstart = j - L + 1;
            bool ok = true;
            for (int t = 0; t < L; ++t) {
              int ut = pi[bstart + t];
              if (i + t < prop_l[ut] || i + t > prop_r[ut]) { ok = false; break; }
            }
            if (!ok) continue;
            for (int k = i; k < bstart && ok; ++k) {
              int w = pi[k];
              if (k + L > prop_r[w]) ok = false;
              for (int t = 0; t < L && ok; ++t) {
                if (edge_uv(w, pi[bstart + t])) ok = false;
              }
            }
            if (!ok) continue;
            i128 blkO = P_O[j + 1] - P_O[bstart], blkPin = P_pin[j + 1] - P_pin[bstart];
            i128 midO = P_O[bstart] - P_O[i], midPin = P_pin[bstart] - P_pin[i];
            i128 dC = blkO * midPin - blkPin * midO;
            i64 dG = static_cast<i64>(mat_S(pi[j], pi[i])) - mat_S(pi[bstart - 1], pi[bstart]);
            i64 dE = static_cast<i64>(mat_R(pi[j], pi[i])) - mat_R(pi[bstart - 1], pi[bstart]);
            i64 dP = gls_mode ? (static_cast<i64>(mat_pen(pi[j], pi[i])) - mat_pen(pi[bstart - 1], pi[bstart])) : 0;
            double bval = wG * dG - wE * dE - wC * static_cast<double>(dC) - (gls_mode ? gls_alpha * dP : 0.0);
            double ub = bval + (max_in[pi[bstart]] - min_in[pi[i]]) + (max_out[pi[bstart - 1]] - min_out[pi[j]]);
            if (ub > 1e-12 || dC < 0) {
              moves.push_back({static_cast<int16_t>(i), static_cast<int16_t>(j), 5, static_cast<uint8_t>(L), 0,
                               static_cast<int16_t>(pi[bstart]), static_cast<int16_t>(pi[bstart - 1]), dG, dE, dP, dC, bval});
            }
          }
        }

        int max_L_perm = (gls_mode && N > 250) ? 5 : 6;
        for (int L = 3; L <= max_L_perm; ++L) {
          if (i + L > N) break;
          int sub[6];
          uint8_t prereq[6] = {0};
          for (int a = 0; a < L; ++a) sub[a] = pi[i + a];
          for (int a = 0; a < L; ++a) {
            for (int b = 0; b < L; ++b) {
              if (a != b && edge_uv(sub[a], sub[b])) prereq[b] |= static_cast<uint8_t>(1U << a);
            }
          }
          i64 orig_G = PS[i + L - 1] - PS[i];
          i64 orig_E = PR[i + L - 1] - PR[i];
          i64 orig_P = gls_mode ? (PPen[i + L - 1] - PPen[i]) : 0;
          i128 orig_C = 0, accO = 0;
          for (int a = 0; a < L; ++a) {
            orig_C += static_cast<i128>(pin[sub[a]]) * accO;
            accO += O[sub[a]];
          }
          for (int p = 0; p < L * L; ++p) kslots[p][0].valid = kslots[p][1].valid = false;

          auto dfs = [&](auto& self, int step, uint8_t mask, int first_idx, int last_idx,
                         i128 cO, i128 cC, i64 cG, i64 cE, i64 cP, uint32_t pk, bool is_id) -> void {
            if (step == L) {
              if (is_id) return;
              i128 dC = cC - orig_C;
              i64 dG = cG - orig_G;
              i64 dE = cE - orig_E;
              i64 dP = gls_mode ? (cP - orig_P) : 0;
              double s0 = wG * dG - wE * dE - wC * static_cast<double>(dC) - (gls_mode ? gls_alpha * dP : 0.0);
              double s2 = s0 - 4.0 * wC * static_cast<double>(dC);
              int pidx = first_idx * L + last_idx;
              if (!kslots[pidx][0].valid || s0 > kslots[pidx][0].s0) {
                kslots[pidx][0] = {true, pk, dG, dE, dP, dC, s0, s2};
              }
              if (dC < 0 && (!kslots[pidx][1].valid || s2 > kslots[pidx][1].s2)) {
                kslots[pidx][1] = {true, pk, dG, dE, dP, dC, s0, s2};
              }
              return;
            }
            int pk_pos = i + step;
            for (int nxt = 0; nxt < L; ++nxt) {
              if (mask & (1U << nxt)) continue;
              if ((mask & prereq[nxt]) != prereq[nxt]) continue;
              int un = sub[nxt];
              if (pk_pos < prop_l[un] || pk_pos > prop_r[un]) continue;
              i64 nG = cG + ((step > 0) ? mat_S(sub[last_idx], un) : 0);
              i64 nE = cE + ((step > 0) ? mat_R(sub[last_idx], un) : 0);
              i64 nP = (gls_mode && step > 0) ? (cP + mat_pen(sub[last_idx], un)) : cP;
              i128 nC = cC + static_cast<i128>(pin[un]) * cO;
              uint32_t npk = pk | (static_cast<uint32_t>(nxt) << (step * 3));
              self(self, step + 1, static_cast<uint8_t>(mask | (1U << nxt)),
                   (step == 0) ? nxt : first_idx, nxt, cO + O[un], nC, nG, nE, nP,
                   npk, is_id && (nxt == step));
            }
          };
          dfs(dfs, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, true);

          for (int fa = 0; fa < L; ++fa) {
            for (int la = 0; la < L; ++la) {
              int pidx = fa * L + la;
              int fu = sub[fa], lu = sub[la];
              for (int sl = 0; sl < 2; ++sl) {
                if (!kslots[pidx][sl].valid) continue;
                if (sl == 1 && kslots[pidx][0].valid && kslots[pidx][1].packed == kslots[pidx][0].packed) continue;
                const auto& ks = kslots[pidx][sl];
                double ub = ks.s0 + (max_in[fu] - min_in[u]) + (max_out[lu] - min_out[sub[L - 1]]);
                if (ub > 1e-12 || ks.dCost < 0) {
                  moves.push_back({static_cast<int16_t>(i), static_cast<int16_t>(i + L - 1),
                                   6, static_cast<uint8_t>(L), ks.packed,
                                   static_cast<int16_t>(fu), static_cast<int16_t>(lu),
                                   ks.dG, ks.dE, ks.dPen, ks.dCost, ks.s0});
                }
              }
            }
          }
        }

        start_end[i] = static_cast<int>(moves.size());
      }
      if (moves.empty() || timer.elapsed() >= deadline_sec) break;
      start_beg[N - 1] = start_end[N - 1] = static_cast<int>(moves.size());

      auto run_dp = [&](double lambda, int& out_best_slot, vector<int>& out_cand,
                        i64& out_dG, i64& out_dE, i128& out_dC, double& out_sc) {
        out_best_slot = -1;
        if (timer.elapsed() >= deadline_sec) return;
        dp_cnt.assign(N + 1, 0);
        dp[0] = {0.0, 0, 0, 0, 0, -1, -1, -1, -1};
        dp_cnt[0] = 1;

        auto push_state = [&](int nk, const DynaState& ns, bool is_untouched) {
          DynaState* arr = &dp[nk * 7];
          int& cnt = dp_cnt[nk];
          if (is_untouched) {
            if (cnt == 0 || arr[0].prev_k == -2) {
              if (cnt == 0) cnt = 1;
              arr[0] = ns;
            } else if (ns.score > arr[0].score) {
              arr[0] = ns;
            }
            return;
          }
          if (cnt == 0) {
            arr[0] = {-1e30, 0, 0, 0, 0, -1, -2, -1, -1};
            arr[1] = ns;
            cnt = 2;
            return;
          }
          for (int s = 1; s < cnt; ++s) {
            if (arr[s].last_u == ns.last_u) {
              if (ns.score > arr[s].score) arr[s] = ns;
              return;
            }
          }
          if (cnt < 7) {
            arr[cnt++] = ns;
          } else {
            int worst = 1;
            for (int s = 2; s < 7; ++s) {
              if (arr[s].score < arr[worst].score) worst = s;
            }
            if (ns.score > arr[worst].score) arr[worst] = ns;
          }
        };

        for (int k = 0; k < N; ++k) {
          int cnt = dp_cnt[k];
          if (cnt == 0) continue;
          const DynaState* cur_arr = &dp[k * 7];
          int uk = pi[k];
          for (int s = 0; s < cnt; ++s) {
            const auto& st = cur_arr[s];
            if (st.prev_k == -2) continue;
            i64 edG = (k > 0) ? (static_cast<i64>(mat_S(st.last_u, uk)) - mat_S(pi[k - 1], uk)) : 0;
            i64 edE = (k > 0) ? (static_cast<i64>(mat_R(st.last_u, uk)) - mat_R(pi[k - 1], uk)) : 0;
            i64 edP = (gls_mode && k > 0) ? (static_cast<i64>(mat_pen(st.last_u, uk)) - mat_pen(pi[k - 1], uk)) : 0;
            double sc = st.score + wG * edG - wE * edE - (gls_mode ? gls_alpha * edP : 0.0);
            push_state(k + 1, {sc, st.dG + edG, st.dE + edE, st.dPen + edP, st.dCost,
                               static_cast<int16_t>(uk), static_cast<int16_t>(k),
                               static_cast<int8_t>(s), -1}, true);
          }

          for (int mi = start_beg[k]; mi < start_end[k]; ++mi) {
            const auto& m = moves[mi];
            double best_sc = -1e30;
            int best_s = -1;
            i64 b_edG = 0, b_edE = 0, b_edP = 0;
            for (int s = 0; s < cnt; ++s) {
              const auto& st = cur_arr[s];
              if (st.prev_k == -2) continue;
              i64 edG = (k > 0) ? (static_cast<i64>(mat_S(st.last_u, m.first_u)) - mat_S(pi[k - 1], uk)) : 0;
              i64 edE = (k > 0) ? (static_cast<i64>(mat_R(st.last_u, m.first_u)) - mat_R(pi[k - 1], uk)) : 0;
              i64 edP = (gls_mode && k > 0) ? (static_cast<i64>(mat_pen(st.last_u, m.first_u)) - mat_pen(pi[k - 1], uk)) : 0;
              double sc = st.score + m.base_val - lambda * static_cast<double>(m.dCost) +
                          wG * edG - wE * edE - (gls_mode ? gls_alpha * edP : 0.0);
              if (sc > best_sc) {
                best_sc = sc; best_s = s; b_edG = edG; b_edE = edE; b_edP = edP;
              }
            }
            if (best_s != -1) {
              const auto& st = cur_arr[best_s];
              push_state(m.j + 1, {best_sc, st.dG + m.dG + b_edG, st.dE + m.dE + b_edE,
                                   st.dPen + m.dPen + b_edP, st.dCost + m.dCost,
                                   m.last_u, static_cast<int16_t>(k), static_cast<int8_t>(best_s), mi}, false);
            }
          }
        }

        out_sc = -1e30;
        for (int s = 0; s < dp_cnt[N]; ++s) {
          const auto& st = dp[N * 7 + s];
          if (st.prev_k == -2) continue;
          if (st.score > out_sc) { out_sc = st.score; out_best_slot = s; }
        }
        if (out_best_slot == -1) return;
        const auto& fin = dp[N * 7 + out_best_slot];
        out_dG = fin.dG;
        out_dE = fin.dE;
        out_dC = fin.dCost;

        out_cand = pi;
        int ck = N, cslot = out_best_slot;
        while (ck > 0) {
          const auto& st = dp[ck * 7 + cslot];
          if (st.move_idx >= 0) {
            const auto& m = moves[st.move_idx];
            if (m.kind == 0) {
              swap(out_cand[m.i], out_cand[m.j]);
            } else if (m.kind == 1) {
              int x = out_cand[m.i];
              for (int t = m.i; t < m.j; ++t) out_cand[t] = out_cand[t + 1];
              out_cand[m.j] = x;
            } else if (m.kind == 2) {
              int x = out_cand[m.j];
              for (int t = m.j; t > m.i; --t) out_cand[t] = out_cand[t - 1];
              out_cand[m.i] = x;
            } else if (m.kind == 4) {
              int L = m.param, buf[4];
              for (int t = 0; t < L; ++t) buf[t] = out_cand[m.i + t];
              int sh = m.j - m.i - L + 1;
              for (int t = 0; t < sh; ++t) out_cand[m.i + t] = out_cand[m.i + L + t];
              for (int t = 0; t < L; ++t) out_cand[m.i + sh + t] = buf[t];
            } else if (m.kind == 5) {
              int L = m.param, buf[4], bs = m.j - L + 1;
              for (int t = 0; t < L; ++t) buf[t] = out_cand[bs + t];
              for (int t = bs - 1; t >= m.i; --t) out_cand[t + L] = out_cand[t];
              for (int t = 0; t < L; ++t) out_cand[m.i + t] = buf[t];
            } else if (m.kind == 6) {
              int L = m.param, orig[6];
              for (int t = 0; t < L; ++t) orig[t] = out_cand[m.i + t];
              for (int t = 0; t < L; ++t) out_cand[m.i + t] = orig[(m.packed >> (t * 3)) & 7U];
            }
          }
          ck = st.prev_k;
          cslot = st.prev_slot;
        }
      };

      vector<int> best_cand, tmp_cand;
      int bslot = -1;
      i64 dG = 0, dE = 0;
      i128 dC = 0;
      double sc = 0.0;

      if (repair_mode) {
        double lam = 8.0 * wC;
        i128 best_nc = cur_cost;
        for (int it = 0; it < 4 && timer.elapsed() < deadline_sec; ++it) {
          run_dp(lam, bslot, tmp_cand, dG, dE, dC, sc);
          if (bslot != -1 && cur_cost + dC < best_nc) {
            best_nc = cur_cost + dC;
            best_cand = std::move(tmp_cand);
          }
          if (best_nc <= B) break;
          lam *= 3.0;
        }
        if (!best_cand.empty()) {
          pi = std::move(best_cand);
          rebuild_aux();
          record_best();
          any_global = true;
          if (cur_cost <= B) break;
          continue;
        }
        break;
      }

      double cur_val = gls_mode ? compute_sa_obj(cur_G_m, cur_E_m, cur_cost, 0.0)
                                : compute_points(cur_G_m, cur_E_m, cur_cost);
      double best_new_val = cur_val + 1e-13;

      auto eval_cand = [&](const vector<int>& cnd, i64 gd, i64 ed, i128 cd) {
        if (cur_cost + cd > B) return;
        double nv = gls_mode ? compute_sa_obj(cur_G_m + gd, cur_E_m + ed, cur_cost + cd, 0.0)
                             : compute_points(cur_G_m + gd, cur_E_m + ed, cur_cost + cd);
        if (nv > best_new_val) { best_new_val = nv; best_cand = cnd; }
      };

      run_dp(0.0, bslot, tmp_cand, dG, dE, dC, sc);
      if (bslot != -1) {
        if (cur_cost + dC <= B) {
          eval_cand(tmp_cand, dG, dE, dC);
        } else {
          double lo = 0.0, hi = wC;
          bool found_feas = false;
          for (int k = 0; k < 6 && timer.elapsed() < deadline_sec; ++k) {
            run_dp(hi, bslot, tmp_cand, dG, dE, dC, sc);
            if (bslot != -1 && cur_cost + dC <= B) {
              eval_cand(tmp_cand, dG, dE, dC);
              found_feas = true;
              break;
            }
            lo = hi;
            hi *= 3.0;
          }
          if (found_feas) {
            for (int bs = 0; bs < 5 && timer.elapsed() < deadline_sec; ++bs) {
              double mid = 0.5 * (lo + hi);
              run_dp(mid, bslot, tmp_cand, dG, dE, dC, sc);
              if (bslot != -1 && cur_cost + dC <= B) {
                eval_cand(tmp_cand, dG, dE, dC);
                hi = mid;
              } else {
                lo = mid;
              }
            }
          }
        }
      }

      if (!best_cand.empty()) {
        pi = std::move(best_cand);
        rebuild_aux();
        record_best();
        any_global = true;
      } else {
        break;
      }
    }
    return any_global;
  }

  bool best_shift_for_pos(int i, double gls_alpha = 0.0, double cost_mult = 1.0) {
    int u = pi[i];
    i64 best_dG = 0, best_dE = 0;
    i128 best_dC = 0;
    int best_j = -1;
    bool use_sa_obj = (gls_alpha > 0.0 || cost_mult != 1.0);
    double best_val = use_sa_obj ? compute_sa_obj(cur_G_m, cur_E_m, cur_cost, 0.0, cost_mult)
                                 : compute_points(cur_G_m, cur_E_m, cur_cost);
    int lo = max(prop_l[u], max_pred_pos[u] + 1);
    int hi = min(prop_r[u], min_succ_pos[u] - 1);

    for (int j = i + 1; j <= hi; ++j) {
      if (j - 1 < prop_l[pi[j]]) break;
      i64 dG, dE;
      i128 dC;
      shift_delta(i, j, dG, dE, dC);
      if (cur_cost + dC <= B) {
        double val = use_sa_obj
                         ? (compute_sa_obj(cur_G_m + dG, cur_E_m + dE, cur_cost + dC, 0.0, cost_mult) -
                            (gls_alpha > 0.0 ? gls_alpha * static_cast<double>(shift_pen_delta(i, j)) : 0.0))
                         : compute_points(cur_G_m + dG, cur_E_m + dE, cur_cost + dC);
        if (val > best_val + 1e-13) { best_val = val; best_j = j; best_dG = dG; best_dE = dE; best_dC = dC; }
      }
    }
    for (int j = i - 1; j >= lo; --j) {
      if (j + 1 > prop_r[pi[j]]) break;
      i64 dG, dE;
      i128 dC;
      shift_delta(i, j, dG, dE, dC);
      if (cur_cost + dC <= B) {
        double val = use_sa_obj
                         ? (compute_sa_obj(cur_G_m + dG, cur_E_m + dE, cur_cost + dC, 0.0, cost_mult) -
                            (gls_alpha > 0.0 ? gls_alpha * static_cast<double>(shift_pen_delta(i, j)) : 0.0))
                         : compute_points(cur_G_m + dG, cur_E_m + dE, cur_cost + dC);
        if (val > best_val + 1e-13) { best_val = val; best_j = j; best_dG = dG; best_dE = dE; best_dC = dC; }
      }
    }
    if (best_j != -1) {
      apply_shift(i, best_j, best_dG, best_dE, best_dC);
      record_best();
      return true;
    }
    return false;
  }

  void compound_dynasearch_loop(int max_rounds, double deadline_sec) {
    for (int r = 0; r < max_rounds && timer.elapsed() < deadline_sec; ++r) {
      bool imp = false;
      if (dynasearch_polish(3, deadline_sec)) imp = true;
      if (timer.elapsed() < deadline_sec && unbounded_block_reloc(1.0, false, deadline_sec, 1)) imp = true;
      if (!imp) break;
    }
  }

  // LKH 2-level Ejection Chain using Reduced-Cost Candidates (cand_succ/cand_pred, K=32) + block shifts L=1..3
  void ejection_chain_lkh(double deadline_sec) {
    if (N < 6) return;
    vector<int> saved_pi;
    for (int pass = 0; pass < 2 && timer.elapsed() < deadline_sec; ++pass) {
      bool any = false;
      for (int i = 0; i < N && timer.elapsed() < deadline_sec; ++i) {
        int u = pi[i];
        double base_pts = compute_points(cur_G_m, cur_E_m, cur_cost);
        int targets[16], nt = 0;
        for (int t = 0; t < min(6, static_cast<int>(cand_succ[u].size())); ++t) {
          int pv = pos[cand_succ[u][t]];
          int j = (pv > i) ? pv - 1 : pv;
          if (j >= 0 && j < N && j != i) targets[nt++] = j;
        }
        for (int t = 0; t < min(6, static_cast<int>(cand_pred[u].size())); ++t) {
          int pv = pos[cand_pred[u][t]];
          int j = (pv < i) ? pv + 1 : pv;
          if (j >= 0 && j < N && j != i) targets[nt++] = j;
        }

        for (int ti = 0; ti < nt; ++ti) {
          int j = targets[ti];
          if (!can_shift(i, j)) continue;
          saved_pi = pi;
          i64 sG = cur_G_m, sE = cur_E_m;
          i128 sC = cur_cost;

          i64 dG, dE;
          i128 dC;
          shift_delta(i, j, dG, dE, dC);
          apply_shift(i, j, dG, dE, dC);

          bool improved = (cur_cost <= B && compute_points(cur_G_m, cur_E_m, cur_cost) > base_pts + 1e-13);
          if (!improved) {
            int cand_pos[3] = {j - 1, j + 1, i};
            for (int cp : cand_pos) {
              if (cp >= 0 && cp < N && best_shift_for_pos(cp)) {
                if (cur_cost <= B && compute_points(cur_G_m, cur_E_m, cur_cost) > base_pts + 1e-13) {
                  improved = true;
                  break;
                }
              }
            }
          }
          if (improved) {
            record_best();
            any = true;
            break;
          } else {
            pi = std::move(saved_pi);
            rebuild_aux();
            cur_G_m = sG;
            cur_E_m = sE;
            cur_cost = sC;
          }
        }
      }
      if (!any) break;
    }
  }

  // Exact Scattered Slot DP (K <= 18 non-adjacent slots)
  bool exact_scattered_slot_dp(const vector<int>& slots) {
    int K = static_cast<int>(slots.size());
    if (K < 2 || K > 18) return false;
    for (int a = 0; a + 1 < K; ++a) if (slots[a + 1] - slots[a] < 2) return false;

    int sub[18];
    for (int a = 0; a < K; ++a) sub[a] = pi[slots[a]];

    vector<uint8_t> is_slot(N, 0);
    for (int a = 0; a < K; ++a) is_slot[slots[a]] = 1;

    i128 fixed_O_before[18], fixed_pin_after[18];
    i128 acc_O = 0, acc_pin = 0;
    for (int p = 0, a = 0; p < N; ++p) {
      if (is_slot[p]) fixed_O_before[a++] = acc_O;
      else acc_O += O[pi[p]];
    }
    for (int p = N - 1, a = K - 1; p >= 0; --p) {
      if (is_slot[p]) fixed_pin_after[a--] = acc_pin;
      else acc_pin += pin[pi[p]];
    }

    i128 scat_old_cost = 0;
    {
      i128 pref_sub_O = 0;
      for (int s = 0; s < K; ++s) {
        int u = sub[s];
        i128 ctx = L0 + fixed_O_before[s] + pref_sub_O;
        scat_old_cost += static_cast<i128>(pin[u]) * ctx + static_cast<i128>(pout[u]) * O[u] +
                         static_cast<i128>(O[u]) * fixed_pin_after[s];
        pref_sub_O += O[u];
      }
    }
    i128 scat_budget = static_cast<i128>(B) - (cur_cost - scat_old_cost);

    uint32_t prereq[18] = {0}, postreq[18] = {0};
    for (int a = 0; a < K; ++a) {
      for (int b = 0; b < K; ++b) {
        if (a != b && desc_bs[sub[a]].test(sub[b])) {
          prereq[b] |= (1U << a);
          postreq[a] |= (1U << b);
        }
      }
    }
    uint32_t slot_ok[18] = {0};
    for (int i = 0; i < K; ++i) {
      int u = sub[i], min_p = prop_l[u], max_p = prop_r[u];
      for (int p = 0; p < N; ++p) {
        if (is_slot[p]) continue;
        int w = pi[p];
        if (desc_bs[w].test(u)) min_p = max(min_p, p + 1);
        if (desc_bs[u].test(w)) max_p = min(max_p, p - 1);
      }
      int lo_s = __builtin_popcount(prereq[i]), hi_s = K - 1 - __builtin_popcount(postreq[i]);
      for (int a = lo_s; a <= hi_s; ++a) if (slots[a] >= min_p && slots[a] <= max_p) slot_ok[i] |= (1U << a);
      if (slot_ok[i] == 0) return false;
    }

    uint32_t avail_at_step[18] = {0}, must_placed_before[18] = {0};
    for (int s = 0; s < K; ++s) {
      for (int i = 0; i < K; ++i) {
        if (slot_ok[i] & (1U << s)) avail_at_step[s] |= (1U << i);
        if ((slot_ok[i] >> (s + 1)) == 0) must_placed_before[s] |= (1U << i);
      }
      if (avail_at_step[s] == 0) return false;
    }

    const int FULL = (1 << K) - 1;
    scat_Omask.assign(1 << K, 0);
    for (int m = 1; m <= FULL; ++m) {
      int lsb = m & -m;
      scat_Omask[m] = scat_Omask[m ^ lsb] + O[sub[__builtin_ctz(lsb)]];
    }

    double wG = (U_val > 0.0) ? (0.001 / max(1e-6, static_cast<double>(Q_sum_m + cur_G_m) * 0.001)) : 0.0;
    double wE = 0.002 * 0.001;
    double wC_base = 1.0 / static_cast<double>(B);

    vector<i128> scat_cost(1 << K, 0);
    auto run_scat = [&](double c_mult, bool cap_budget, int out_u[18], i128& out_sc) -> bool {
      double wC = wC_base * c_mult;
      scat_dp.assign(1 << K, -1e30);
      scat_par.assign(1 << K, -1);
      scat_dp[0] = 0.0;
      scat_cost[0] = 0;

      for (int m = 0; m < FULL; ++m) {
        double cur_v = scat_dp[m];
        if (cur_v < -1e25) continue;
        i128 cur_c = scat_cost[m];
        int step = __builtin_popcount(static_cast<unsigned>(m));
        if (step > 0 && (static_cast<uint32_t>(m) & must_placed_before[step - 1]) != must_placed_before[step - 1]) {
          continue;
        }
        int p = slots[step];
        int prev_u = (p > 0) ? pi[p - 1] : -1;
        int next_u = (p + 1 < N) ? pi[p + 1] : -1;
        i128 ctx = L0 + fixed_O_before[step] + scat_Omask[m];

        uint32_t cand = avail_at_step[step] & ~static_cast<uint32_t>(m);
        while (cand) {
          int nxt = __builtin_ctz(cand);
          cand &= (cand - 1);
          if ((static_cast<uint32_t>(m) & prereq[nxt]) != prereq[nxt]) continue;
          int u = sub[nxt];
          i128 c = static_cast<i128>(pin[u]) * ctx + static_cast<i128>(pout[u]) * O[u] +
                   static_cast<i128>(O[u]) * fixed_pin_after[step];
          i128 nc = cur_c + c;
          if (cap_budget && nc > scat_budget) continue;
          double g = 0.0, e = 0.0;
          if (prev_u >= 0) { g += mat_S(prev_u, u); e += mat_R(prev_u, u); }
          if (next_u >= 0) { g += mat_S(u, next_u); e += mat_R(u, next_u); }
          double val = cur_v + wG * g - wE * e - wC * static_cast<double>(c);
          int nm = m | (1 << nxt);
          if (val > scat_dp[nm]) {
            scat_dp[nm] = val;
            scat_cost[nm] = nc;
            scat_par[nm] = static_cast<int8_t>(nxt);
          }
        }
      }
      if (scat_dp[FULL] < -1e25) return false;
      out_sc = scat_cost[FULL];
      int m = FULL;
      for (int s = K - 1; s >= 0; --s) {
        int idx = scat_par[m];
        out_u[s] = sub[idx];
        m ^= (1 << idx);
      }
      return true;
    };

    int assign_u[18];
    i128 sc_cost = 0;
    if (!run_scat(1.0, false, assign_u, sc_cost)) return false;

    double old_pts = compute_points(cur_G_m, cur_E_m, cur_cost);
    int best_assign[18];
    double best_new_pts = old_pts;
    bool have_cand = false;

    auto try_eval = [&](const int cand_u[18]) {
      bool same = true;
      for (int s = 0; s < K; ++s) if (pi[slots[s]] != cand_u[s]) { same = false; break; }
      if (same) return;
      i64 dG = 0, dE = 0;
      i128 nc = cur_cost - scat_old_cost, pref_sub_O = 0;
      for (int s = 0; s < K; ++s) {
        int u_old = sub[s], u_new = cand_u[s], p = slots[s];
        if (p > 0) {
          dG += static_cast<i64>(mat_S(pi[p - 1], u_new)) - mat_S(pi[p - 1], u_old);
          dE += static_cast<i64>(mat_R(pi[p - 1], u_new)) - mat_R(pi[p - 1], u_old);
        }
        if (p + 1 < N) {
          dG += static_cast<i64>(mat_S(u_new, pi[p + 1])) - mat_S(u_old, pi[p + 1]);
          dE += static_cast<i64>(mat_R(u_new, pi[p + 1])) - mat_R(u_old, pi[p + 1]);
        }
        i128 ctx = L0 + fixed_O_before[s] + pref_sub_O;
        nc += static_cast<i128>(pin[u_new]) * ctx + static_cast<i128>(pout[u_new]) * O[u_new] +
              static_cast<i128>(O[u_new]) * fixed_pin_after[s];
        pref_sub_O += O[u_new];
      }
      if (nc <= B) {
        double npts = compute_points(cur_G_m + dG, cur_E_m + dE, nc);
        if (npts > best_new_pts + 1e-13) {
          best_new_pts = npts;
          for (int s = 0; s < K; ++s) best_assign[s] = cand_u[s];
          have_cand = true;
        }
      }
    };

    if (sc_cost <= scat_budget) {
      try_eval(assign_u);
    } else {
      static const double mults[] = {1.5, 4.0, 16.0, 1024.0};
      for (double cm : mults) if (run_scat(cm, true, assign_u, sc_cost)) try_eval(assign_u);
    }

    if (!have_cand) return false;
    for (int s = 0; s < K; ++s) pi[slots[s]] = best_assign[s];
    rebuild_aux();
    record_best();
    return true;
  }

  void scattered_slot_dp_phase(double deadline_sec) {
    if (N < 6) return;
    int K = min(16, (N + 1) / 2);
    if (K < 3) return;
    double wG = (U_val > 0.0) ? (0.001 / max(1e-6, static_cast<double>(Q_sum_m + cur_G_m) * 0.001)) : 0.0;
    double wE = 0.002 * 0.001;
    vector<int> slots;
    slots.reserve(K);
    for (int round = 0; round < 48 && timer.elapsed() < deadline_sec; ++round) {
      slots.clear();
      int band_w = min(N, rng.next_int(50, 90));
      int band_l = (N > band_w) ? rng.next_int(0, N - band_w) : 0;
      int band_r = band_l + band_w - 1;
      vector<uint8_t> blocked(N, 0);
      if (round % 3 == 0) {
        vector<pair<double, int>> cand;
        cand.reserve(band_w);
        for (int p = band_l; p <= band_r; ++p) {
          double g = 0.0;
          if (p > 0) g += wG * static_cast<double>(mat_S(pi[p - 1], pi[p])) - wE * static_cast<double>(mat_R(pi[p - 1], pi[p]));
          if (p + 1 < N) g += wG * static_cast<double>(mat_S(pi[p], pi[p + 1])) - wE * static_cast<double>(mat_R(pi[p], pi[p + 1]));
          cand.push_back({g + 0.0005 * rng.next_double(), p});
        }
        sort(cand.begin(), cand.end());
        for (const auto& pr : cand) {
          int p = pr.second;
          if (!blocked[p]) {
            slots.push_back(p);
            blocked[p] = 1;
            if (p > 0) blocked[p - 1] = 1;
            if (p + 1 < N) blocked[p + 1] = 1;
            if (static_cast<int>(slots.size()) == K) break;
          }
        }
      } else {
        int tries = 0;
        while (static_cast<int>(slots.size()) < K && tries < 256) {
          tries++;
          int p = rng.next_int(band_l, band_r);
          if (!blocked[p]) {
            slots.push_back(p);
            blocked[p] = 1;
            if (p > 0) blocked[p - 1] = 1;
            if (p + 1 < N) blocked[p + 1] = 1;
          }
        }
      }
      if (static_cast<int>(slots.size()) >= 3) {
        sort(slots.begin(), slots.end());
        exact_scattered_slot_dp(slots);
      }
    }
  }

  void fast_cost_rescue(vector<int>& perm, i128& nc, i64& ng, i64& ne) const {
    if (nc <= B) return;
    int sz = static_cast<int>(perm.size());
    for (int pass = 0; pass < 4 && nc > B; ++pass) {
      bool moved = false;
      for (int k = 0; k + 1 < sz; ++k) {
        int u = perm[k], v = perm[k + 1];
        if (k + 1 > prop_r[u] || k < prop_l[v] || edge_uv(u, v)) continue;
        i128 dC = static_cast<i128>(pin[u]) * O[v] - static_cast<i128>(pin[v]) * O[u];
        if (dC < 0) {
          perm[k] = v;
          perm[k + 1] = u;
          nc += dC;
          moved = true;
          if (nc <= B) break;
        }
      }
      if (!moved) break;
    }
    full_eval(perm, nc, ng, ne);
  }

  bool scatter_lns(int K_rem) {
    if (N < 10 || K_rem < 2) return false;
    K_rem = min(K_rem, N / 3);
    vector<uint8_t> removed(N, 0);
    vector<int> rem_nodes;
    rem_nodes.reserve(K_rem);
    while (static_cast<int>(rem_nodes.size()) < K_rem) {
      int u = pi[rng.next_int(0, N - 1)];
      if (!removed[u]) { removed[u] = 1; rem_nodes.push_back(u); }
    }
    vector<int> rem_ordered;
    rem_ordered.reserve(K_rem);
    for (int u : topo_order) if (removed[u]) rem_ordered.push_back(u);
    vector<int> base;
    base.reserve(N);
    for (int u : pi) if (!removed[u]) base.push_back(u);

    i128 base_cost = 0;
    i64 base_G = 0, base_E = 0;
    full_eval(base, base_cost, base_G, base_E);
    int K_tot = static_cast<int>(rem_ordered.size());

    double wG = (U_val > 0.0) ? (0.001 / max(1e-6, static_cast<double>(Q_sum_m + cur_G_m) * 0.001)) : 0.0;
    double wE = 0.002 * 0.001;
    double wC = 1.0 / static_cast<double>(B);

    vector<i128> prefO, prefPin;
    for (int idx = 0; idx < K_tot; ++idx) {
      int u = rem_ordered[idx];
      int rem_left = K_tot - 1 - idx;
      int sz = static_cast<int>(base.size());

      int c_desc_rem = 0;
      for (int j = idx + 1; j < K_tot; ++j) if (desc_bs[u].test(rem_ordered[j])) c_desc_rem++;

      int min_p = max(0, prop_l[u] - (rem_left - c_desc_rem));
      int max_p = min(sz, prop_r[u]);
      for (int k = 0; k < sz; ++k) {
        int w = base[k];
        if (anc_bs[u].test(w)) min_p = max(min_p, k + 1);
        if (desc_bs[u].test(w)) max_p = min(max_p, k);
      }
      int earliest_p = sz;
      while (earliest_p > min_p && earliest_p <= prop_r[base[earliest_p - 1]]) earliest_p--;
      int low_p = max(min_p, earliest_p);

      int latest_p = max_p;
      for (int k = 0; k < latest_p; ++k) {
        if (prop_l[base[k]] - k > rem_left) { latest_p = k; break; }
      }
      if (low_p > latest_p) return false;

      prefO.assign(sz + 1, 0);
      prefPin.assign(sz + 1, 0);
      for (int k = 0; k < sz; ++k) {
        prefO[k + 1] = prefO[k] + O[base[k]];
        prefPin[k + 1] = prefPin[k] + pin[base[k]];
      }

      i128 rem_min_lb = 0;
      for (int j = idx + 1; j < K_tot; ++j) {
        int v = rem_ordered[j];
        rem_min_lb += static_cast<i128>(pin[v]) * L0 + static_cast<i128>(pout[v]) * O[v];
      }

      int best_feas_p = -1, best_minC_p = -1;
      double best_feas_sc = -1e30;
      i128 best_feas_dC = 0, best_minC = 0;

      for (int p = low_p; p <= latest_p; ++p) {
        double dG = 0.0, dE = 0.0;
        if (p > 0) { dG += mat_S(base[p - 1], u); dE += mat_R(base[p - 1], u); }
        if (p < sz) { dG += mat_S(u, base[p]); dE += mat_R(u, base[p]); }
        if (p > 0 && p < sz) { dG -= mat_S(base[p - 1], base[p]); dE -= mat_R(base[p - 1], base[p]); }
        i128 ctx = L0 + prefO[p];
        i128 dC = static_cast<i128>(pin[u]) * ctx + static_cast<i128>(pout[u]) * O[u] +
                  static_cast<i128>(O[u]) * (prefPin[sz] - prefPin[p]);
        if (best_minC_p == -1 || dC < best_minC) { best_minC = dC; best_minC_p = p; }
        if (base_cost + dC + rem_min_lb <= B) {
          double sc = wG * dG - wE * dE - wC * static_cast<double>(dC);
          if (sc > best_feas_sc) { best_feas_sc = sc; best_feas_p = p; best_feas_dC = dC; }
        }
      }

      int chosen_p = (best_feas_p != -1) ? best_feas_p : best_minC_p;
      if (chosen_p == -1) return false;
      base_cost += (best_feas_p != -1) ? best_feas_dC : best_minC;
      base.insert(base.begin() + chosen_p, u);
    }

    for (int k = 0; k < N; ++k) if (k < prop_l[base[k]] || k > prop_r[base[k]]) return false;
    i128 nc = 0;
    i64 ng = 0, ne = 0;
    full_eval(base, nc, ng, ne);
    if (nc > B) fast_cost_rescue(base, nc, ng, ne);
    if (nc <= B) {
      double old_pts = compute_points(cur_G_m, cur_E_m, cur_cost);
      double new_pts = compute_points(ng, ne, nc);
      if (new_pts > old_pts + 1e-13) {
        pi = std::move(base);
        rebuild_aux();
        record_best();
        return true;
      }
    }
    return false;
  }

  bool regret2_ruin_recreate(int K_rem, int mode) {
    if (N < 12 || K_rem < 4) return false;
    K_rem = min(K_rem, N / 3);
    if (K_rem < 4) return false;

    vector<uint8_t> removed(N, 0);
    vector<int> rem_nodes;
    rem_nodes.reserve(K_rem);

    double wG = (U_val > 0.0) ? (0.001 / max(1e-6, static_cast<double>(Q_sum_m + cur_G_m) * 0.001)) : 0.0;
    double wE = 0.002 * 0.001;
    double wC = 1.0 / static_cast<double>(B);

    auto node_badness = [&](int p) -> double {
      int u = pi[p];
      double b = 0.0;
      if (p > 0) {
        int pr = pi[p - 1];
        b -= wG * mat_S(pr, u) - wE * mat_R(pr, u);
        if (pin[u] * O[pr] > pin[pr] * O[u]) {
          b += wC * static_cast<double>(static_cast<i128>(pin[u]) * O[pr] - static_cast<i128>(pin[pr]) * O[u]);
        }
      }
      if (p + 1 < N) {
        int nx = pi[p + 1];
        b -= wG * mat_S(u, nx) - wE * mat_R(u, nx);
        if (pin[nx] * O[u] > pin[u] * O[nx]) {
          b += wC * static_cast<double>(static_cast<i128>(pin[nx]) * O[u] - static_cast<i128>(pin[u]) * O[nx]);
        }
      }
      return b;
    };

    if (mode == 1 && N >= 20) {
      int blk = max(3, K_rem / 2);
      vector<pair<double, int>> cands;
      cands.reserve(N);
      for (int p = 0; p < N; ++p) cands.push_back({node_badness(p) * (0.6 + 0.8 * rng.next_double()), p});
      sort(cands.rbegin(), cands.rend());
      int blocks_taken = 0;
      for (const auto& pr : cands) {
        int c = pr.second;
        int l = max(0, c - blk / 2), r = min(N - 1, l + blk - 1);
        l = max(0, r - blk + 1);
        bool overlap = false;
        for (int k = l; k <= r; ++k) if (removed[pi[k]]) { overlap = true; break; }
        if (overlap) continue;
        for (int k = l; k <= r && static_cast<int>(rem_nodes.size()) < K_rem; ++k) {
          removed[pi[k]] = 1;
          rem_nodes.push_back(pi[k]);
        }
        if (++blocks_taken >= 2 || static_cast<int>(rem_nodes.size()) >= K_rem) break;
      }
    } else {
      vector<pair<double, int>> cands;
      cands.reserve(N);
      for (int p = 0; p < N; ++p) cands.push_back({node_badness(p) + 0.002 * rng.next_double(), pi[p]});
      sort(cands.rbegin(), cands.rend());
      for (int i = 0; i < min(K_rem, N); ++i) {
        int u = cands[i].second;
        if (!removed[u]) { removed[u] = 1; rem_nodes.push_back(u); }
      }
    }
    if (static_cast<int>(rem_nodes.size()) < 4) return false;

    vector<int> base;
    base.reserve(N);
    for (int u : pi) if (!removed[u]) base.push_back(u);

    i128 base_cost = 0;
    i64 base_G = 0, base_E = 0;
    full_eval(base, base_cost, base_G, base_E);

    vector<int> rem = std::move(rem_nodes);
    int K_tot = static_cast<int>(rem.size());
    vector<i128> prefO, prefPin;

    for (int step = 0; step < K_tot; ++step) {
      int sz = static_cast<int>(base.size());
      int rem_left = K_tot - 1 - step;
      prefO.assign(sz + 1, 0);
      prefPin.assign(sz + 1, 0);
      for (int k = 0; k < sz; ++k) {
        prefO[k + 1] = prefO[k] + O[base[k]];
        prefPin[k + 1] = prefPin[k] + pin[base[k]];
      }
      int earliest_p = sz;
      while (earliest_p > 0 && earliest_p <= prop_r[base[earliest_p - 1]]) earliest_p--;

      int latest_global_p = sz;
      for (int k = 0; k < sz; ++k) {
        if (prop_l[base[k]] - k > rem_left) { latest_global_p = k; break; }
      }

      i128 tot_rem_lb = 0;
      for (int v : rem) tot_rem_lb += static_cast<i128>(pin[v]) * L0 + static_cast<i128>(pout[v]) * O[v];

      int chosen_idx = -1, chosen_pos = -1;
      i128 chosen_dC = 0;
      double best_regret = -1e30;

      for (int ri = 0; ri < static_cast<int>(rem.size()); ++ri) {
        int u = rem[ri];
        int c_anc_rem = 0, c_desc_rem = 0;
        for (int rj = 0; rj < static_cast<int>(rem.size()); ++rj) {
          if (rj == ri) continue;
          int v = rem[rj];
          if (anc_bs[u].test(v)) c_anc_rem++;
          if (desc_bs[u].test(v)) c_desc_rem++;
        }

        int min_p = max(0, prop_l[u] - (rem_left - c_desc_rem));
        int max_p = min({sz, prop_r[u] - c_anc_rem, latest_global_p});
        for (int k = 0; k < sz; ++k) {
          int w = base[k];
          if (anc_bs[u].test(w)) min_p = max(min_p, k + 1);
          if (desc_bs[u].test(w)) max_p = min(max_p, k);
        }
        int low_p = max(min_p, earliest_p);
        if (low_p > max_p) return false;

        i128 u_lb = static_cast<i128>(pin[u]) * L0 + static_cast<i128>(pout[u]) * O[u];
        i128 rem_min_lb = tot_rem_lb - u_lb;

        double f_best1 = -1e30, f_best2 = -1e30;
        int f_best_p = -1, minC_p = -1;
        i128 f_best_dC = 0, minC_dC = 0;

        for (int p = low_p; p <= max_p; ++p) {
          double dG = 0.0, dE = 0.0;
          if (p > 0) { dG += mat_S(base[p - 1], u); dE += mat_R(base[p - 1], u); }
          if (p < sz) { dG += mat_S(u, base[p]); dE += mat_R(u, base[p]); }
          if (p > 0 && p < sz) { dG -= mat_S(base[p - 1], base[p]); dE -= mat_R(base[p - 1], base[p]); }
          i128 ctx = L0 + prefO[p];
          i128 dC = static_cast<i128>(pin[u]) * ctx + static_cast<i128>(pout[u]) * O[u] +
                    static_cast<i128>(O[u]) * (prefPin[sz] - prefPin[p]);
          if (minC_p == -1 || dC < minC_dC) { minC_dC = dC; minC_p = p; }
          if (base_cost + dC + rem_min_lb <= B) {
            double sc = wG * dG - wE * dE - wC * static_cast<double>(dC);
            if (sc > f_best1) { f_best2 = f_best1; f_best1 = sc; f_best_p = p; f_best_dC = dC; }
            else if (sc > f_best2) { f_best2 = sc; }
          }
        }

        int p_use = (f_best_p != -1) ? f_best_p : minC_p;
        if (p_use == -1) return false;
        i128 dC_use = (f_best_p != -1) ? f_best_dC : minC_dC;
        double reg = (f_best_p != -1) ? ((f_best2 > -1e25) ? (f_best1 - f_best2) : 1e18) : 1e17;
        if (reg > best_regret) { best_regret = reg; chosen_idx = ri; chosen_pos = p_use; chosen_dC = dC_use; }
      }
      if (chosen_idx == -1) return false;
      int chosen_u = rem[chosen_idx];
      base_cost += chosen_dC;
      base.insert(base.begin() + chosen_pos, chosen_u);
      rem.erase(rem.begin() + chosen_idx);
    }

    for (int k = 0; k < N; ++k) if (k < prop_l[base[k]] || k > prop_r[base[k]]) return false;
    i128 nc = 0;
    i64 ng = 0, ne = 0;
    full_eval(base, nc, ng, ne);
    if (nc > B) fast_cost_rescue(base, nc, ng, ne);
    if (nc <= B) {
      double old_pts = compute_points(cur_G_m, cur_E_m, cur_cost);
      double new_pts = compute_points(ng, ne, nc);
      if (new_pts > old_pts + 1e-13) {
        pi = std::move(base);
        rebuild_aux();
        record_best();
        return true;
      }
    }
    return false;
  }

  void penalize_top_edges(int cnt = 3) {
    if (N < 3) return;
    double wG = (U_val > 0.0) ? (0.001 / max(1e-6, static_cast<double>(Q_sum_m + cur_G_m) * 0.001)) : 0.0;
    double wE = 0.002 * 0.001;
    vector<pair<double, int>> cands;
    cands.reserve(N - 1);
    for (int k = 0; k + 1 < N; ++k) {
      int u = pi[k], v = pi[k + 1];
      double edge_loss = -(wG * mat_S(u, v) - wE * mat_R(u, v));
      double wspt_inv = 0.0;
      if (pin[v] * O[u] > pin[u] * O[v]) {
        wspt_inv = static_cast<double>(static_cast<i128>(pin[v]) * O[u] - static_cast<i128>(pin[u]) * O[v]) /
                   static_cast<double>(B);
      }
      double util = (max(0.0, edge_loss + 0.001) + wspt_inv) / (1.0 + static_cast<double>(mat_pen(u, v)));
      cands.push_back({util, k});
    }
    sort(cands.rbegin(), cands.rend());
    for (int i = 0; i < min(cnt, static_cast<int>(cands.size())); ++i) {
      int k = cands[i].second;
      int idx = pi[k] * N + pi[k + 1];
      if (pen[idx] < 250) pen[idx]++;
    }
  }

  void gls_polish_phase(double deadline_sec, double gls_alpha) {
    if (N < 6) return;
    for (int r = 0; r < 10 && timer.elapsed() < deadline_sec; ++r) {
      double prev_best = best_points;
      penalize_top_edges(2);
      dynasearch_polish(1, deadline_sec, true, gls_alpha);
      if (timer.elapsed() < deadline_sec) unbounded_block_reloc(1.0, false, deadline_sec, 1, gls_alpha, 16, 120);
      if (timer.elapsed() < deadline_sec) dynasearch_polish(1, deadline_sec);
      if (timer.elapsed() < deadline_sec) unbounded_block_reloc(1.0, false, deadline_sec, 1);
      if (best_points > prev_best + 1e-13) {
        pi = best_pi;
        rebuild_aux();
      }
    }
  }

  void repair_budget(double max_sec) {
    double deadline = timer.elapsed() + max_sec;
    while (cur_cost > B && timer.elapsed() < deadline) {
      bool moved = false;
      for (int k = 0; k + 1 < N; ++k) {
        if (!can_adj_swap(k)) continue;
        i64 dG_m, dE_m;
        i128 dCost;
        adj_swap_delta(k, dG_m, dE_m, dCost);
        if (dCost < 0) {
          apply_adj_swap(k, dG_m, dE_m, dCost);
          moved = true;
          if (cur_cost <= B) return;
        }
      }
      if (!moved && N >= 2) {
        int i = rng.next_int(0, N - 1), j = rng.next_int(0, N - 1);
        if (can_shift(i, j)) {
          i64 dG_m, dE_m;
          i128 dCost;
          shift_delta(i, j, dG_m, dE_m, dCost);
          if (dCost <= 0 || rng.next_double() < 0.05) apply_shift(i, j, dG_m, dE_m, dCost);
        }
      }
    }
  }

  bool solve_exact_small(double c_mult = 1.0) {
    if (N < 2 || N > 18) return false;
    uint32_t prereq[18] = {0};
    for (int a = 0; a < N; ++a) {
      for (int b = 0; b < N; ++b) if (a != b && edge_uv(a, b)) prereq[b] |= (1U << a);
    }
    const uint32_t FULL = (1U << N) - 1U;
    vector<i128> O_mask(FULL + 1ULL, 0);
    for (uint32_t m = 1; m <= FULL; ++m) {
      uint32_t lsb = m & (~m + 1U);
      O_mask[m] = O_mask[m ^ lsb] + O[__builtin_ctz(lsb)];
    }
    double wG = (U_val > 0.0) ? (0.001 / max(1e-6, static_cast<double>(Q_sum_m + cur_G_m) * 0.001)) : 0.0;
    double wE = 0.002 * 0.001;
    double wC = c_mult / static_cast<double>(B);

    size_t tot = static_cast<size_t>(FULL + 1U) * N;
    vector<double> dp(tot, -1e30);
    vector<int8_t> par(tot, -1);

    for (int a = 0; a < N; ++a) {
      if (prereq[a] != 0 || 0 < prop_l[a] || 0 > prop_r[a]) continue;
      i128 c = static_cast<i128>(pin[a]) * L0 + static_cast<i128>(pout[a]) * O[a];
      dp[static_cast<size_t>(1U << a) * N + a] = -wC * static_cast<double>(c);
    }

    for (uint32_t m = 1; m < FULL; ++m) {
      int pos_k = __builtin_popcount(m);
      i128 ctx = L0 + O_mask[m];
      size_t base = static_cast<size_t>(m) * N;
      for (int last = 0; last < N; ++last) {
        if (!(m & (1U << last))) continue;
        double cur_v = dp[base + last];
        if (cur_v < -1e25) continue;
        for (int nxt = 0; nxt < N; ++nxt) {
          if ((m & (1U << nxt)) || (m & prereq[nxt]) != prereq[nxt]) continue;
          if (pos_k < prop_l[nxt] || pos_k > prop_r[nxt]) continue;
          i128 c = static_cast<i128>(pin[nxt]) * ctx + static_cast<i128>(pout[nxt]) * O[nxt];
          double val = cur_v + wG * mat_S(last, nxt) - wE * mat_R(last, nxt) - wC * static_cast<double>(c);
          uint32_t nm = m | (1U << nxt);
          size_t nidx = static_cast<size_t>(nm) * N + nxt;
          if (val > dp[nidx]) { dp[nidx] = val; par[nidx] = static_cast<int8_t>(last); }
        }
      }
    }

    int best_last = -1;
    double best_val = -1e30;
    size_t full_base = static_cast<size_t>(FULL) * N;
    for (int last = 0; last < N; ++last) {
      if (dp[full_base + last] > best_val) { best_val = dp[full_base + last]; best_last = last; }
    }
    if (best_last == -1) return false;

    vector<int> cand(N);
    uint32_t m = FULL;
    int cur = best_last;
    for (int s = N - 1; s >= 0; --s) {
      cand[s] = cur;
      int p = par[static_cast<size_t>(m) * N + cur];
      m ^= (1U << cur);
      cur = p;
    }
    i128 nc = 0;
    i64 ng = 0, ne = 0;
    full_eval(cand, nc, ng, ne);
    if (nc <= B) {
      double npts = compute_points(ng, ne, nc);
      if (!has_feasible || npts > best_points + 1e-13) {
        pi = std::move(cand);
        rebuild_aux();
        record_best();
        return true;
      }
    }
    return false;
  }

  // POPMUSIC Window Beam DP up to R = 24
  bool popmusic_beam_dp(int L, int K, int beam_w) {
    if (K < 2 || K > 24 || L < 0 || L + K > N) return false;
    int sub[24];
    for (int i = 0; i < K; ++i) sub[i] = pi[L + i];
    uint32_t prereq[24] = {0};
    for (int a = 0; a < K; ++a) {
      for (int b = 0; b < K; ++b) if (a != b && edge_uv(sub[a], sub[b])) prereq[b] |= (1U << a);
    }
    i128 T_L = L0 + P_O[L], win_old_cost = 0;
    {
      i128 ctx = T_L;
      for (int i = 0; i < K; ++i) {
        int u = sub[i];
        win_old_cost += static_cast<i128>(pin[u]) * ctx + static_cast<i128>(pout[u]) * O[u];
        ctx += O[u];
      }
    }
    i128 win_budget = static_cast<i128>(B) - (cur_cost - win_old_cost);

    double wG = (U_val > 0.0) ? (0.001 / max(1e-6, static_cast<double>(Q_sum_m + cur_G_m) * 0.001)) : 0.0;
    double wE = 0.002 * 0.001;
    double wC_base = 1.0 / static_cast<double>(B);
    int prev_out = (L > 0) ? pi[L - 1] : -1;
    int next_out = (L + K < N) ? pi[L + K] : -1;

    struct BState {
      uint32_t mask;
      int8_t last;
      double val;
      i128 O_sum, cost;
      int parent;
    };

    auto run_beam = [&](double c_mult, bool cap_budget, int out_ord[24], i128& out_wcost) -> bool {
      double wC = wC_base * c_mult;
      vector<vector<BState>> layers(K);
      for (int a = 0; a < K; ++a) {
        if (prereq[a] != 0) continue;
        int u = sub[a];
        if (L < prop_l[u] || L > prop_r[u]) continue;
        i128 c = static_cast<i128>(pin[u]) * T_L + static_cast<i128>(pout[u]) * O[u];
        if (cap_budget && c > win_budget) continue;
        double g = (prev_out >= 0) ? static_cast<double>(mat_S(prev_out, u)) : 0.0;
        double e = (prev_out >= 0) ? static_cast<double>(mat_R(prev_out, u)) : 0.0;
        layers[0].push_back({1U << a, static_cast<int8_t>(a), wG * g - wE * e - wC * static_cast<double>(c), O[u], c, -1});
      }
      if (layers[0].empty()) return false;

      uint32_t FULL = (1U << K) - 1U;
      for (int step = 1; step < K; ++step) {
        int pos_k = L + step;
        const auto& cur_l = layers[step - 1];
        auto& nxt_l = layers[step];
        nxt_l.reserve(min(beam_w * K, 2048));
        for (int p_idx = 0; p_idx < static_cast<int>(cur_l.size()); ++p_idx) {
          const auto& st = cur_l[p_idx];
          int u_last = sub[st.last];
          i128 ctx = T_L + st.O_sum;
          for (int nxt = 0; nxt < K; ++nxt) {
            if ((st.mask & (1U << nxt)) || (st.mask & prereq[nxt]) != prereq[nxt]) continue;
            int u_nxt = sub[nxt];
            if (pos_k < prop_l[u_nxt] || pos_k > prop_r[u_nxt]) continue;
            i128 c = static_cast<i128>(pin[u_nxt]) * ctx + static_cast<i128>(pout[u_nxt]) * O[u_nxt];
            i128 nc = st.cost + c;
            if (cap_budget && nc > win_budget) continue;
            double g = static_cast<double>(mat_S(u_last, u_nxt));
            double e = static_cast<double>(mat_R(u_last, u_nxt));
            uint32_t nm = st.mask | (1U << nxt);
            if (nm == FULL && next_out >= 0) {
              g += static_cast<double>(mat_S(u_nxt, next_out));
              e += static_cast<double>(mat_R(u_nxt, next_out));
            }
            nxt_l.push_back({nm, static_cast<int8_t>(nxt), st.val + wG * g - wE * e - wC * static_cast<double>(c),
                             st.O_sum + O[u_nxt], nc, p_idx});
          }
        }
        if (nxt_l.empty()) return false;
        sort(nxt_l.begin(), nxt_l.end(), [](const BState& a, const BState& b) {
          if (a.mask != b.mask) return a.mask < b.mask;
          if (a.last != b.last) return a.last < b.last;
          return a.val > b.val;
        });
        int w_idx = 0;
        for (int r_idx = 0; r_idx < static_cast<int>(nxt_l.size()); ++r_idx) {
          if (w_idx == 0 || nxt_l[r_idx].mask != nxt_l[w_idx - 1].mask || nxt_l[r_idx].last != nxt_l[w_idx - 1].last) {
            nxt_l[w_idx++] = nxt_l[r_idx];
          }
        }
        nxt_l.resize(w_idx);
        if (static_cast<int>(nxt_l.size()) > beam_w) {
          nth_element(nxt_l.begin(), nxt_l.begin() + beam_w, nxt_l.end(),
                      [](const BState& a, const BState& b) { return a.val > b.val; });
          nxt_l.resize(beam_w);
        }
      }

      int best_idx = 0;
      for (int i = 1; i < static_cast<int>(layers[K - 1].size()); ++i) {
        if (layers[K - 1][i].val > layers[K - 1][best_idx].val) best_idx = i;
      }
      out_wcost = layers[K - 1][best_idx].cost;
      int cur = best_idx;
      for (int s = K - 1; s >= 0; --s) {
        out_ord[s] = sub[layers[s][cur].last];
        cur = layers[s][cur].parent;
      }
      return true;
    };

    auto run_exact = [&](double c_mult, bool cap_budget, int out_ord[24], i128& out_wcost) -> bool {
      const int FULL_E = (1 << K) - 1;
      static i128 O_mask[4096];
      O_mask[0] = 0;
      for (int m = 1; m <= FULL_E; ++m) {
        int lsb = m & -m;
        O_mask[m] = O_mask[m ^ lsb] + O[sub[__builtin_ctz(lsb)]];
      }
      static double dp[4096][12];
      static i128 dp_cost[4096][12];
      static int8_t par[4096][12];
      double wC = wC_base * c_mult;
      for (int m = 0; m <= FULL_E; ++m) {
        for (int last = 0; last < K; ++last) { dp[m][last] = -1e30; dp_cost[m][last] = 0; par[m][last] = -1; }
      }
      for (int a = 0; a < K; ++a) {
        if (prereq[a] != 0) continue;
        int u = sub[a];
        if (L < prop_l[u] || L > prop_r[u]) continue;
        i128 c = static_cast<i128>(pin[u]) * T_L + static_cast<i128>(pout[u]) * O[u];
        if (cap_budget && c > win_budget) continue;
        double g = (prev_out >= 0) ? static_cast<double>(mat_S(prev_out, u)) : 0.0;
        double e = (prev_out >= 0) ? static_cast<double>(mat_R(prev_out, u)) : 0.0;
        dp[1 << a][a] = wG * g - wE * e - wC * static_cast<double>(c);
        dp_cost[1 << a][a] = c;
      }
      for (int m = 1; m < FULL_E; ++m) {
        int step = __builtin_popcount(static_cast<unsigned>(m));
        int pos_k = L + step;
        i128 ctx = T_L + O_mask[m];
        for (int last = 0; last < K; ++last) {
          if (!(m & (1 << last))) continue;
          double cur_v = dp[m][last];
          if (cur_v < -1e25) continue;
          i128 cur_c = dp_cost[m][last];
          int u_last = sub[last];
          for (int nxt = 0; nxt < K; ++nxt) {
            if ((m & (1 << nxt)) || (m & prereq[nxt]) != prereq[nxt]) continue;
            int u_nxt = sub[nxt];
            if (pos_k < prop_l[u_nxt] || pos_k > prop_r[u_nxt]) continue;
            i128 c = static_cast<i128>(pin[u_nxt]) * ctx + static_cast<i128>(pout[u_nxt]) * O[u_nxt];
            i128 nc = cur_c + c;
            if (cap_budget && nc > win_budget) continue;
            double g = static_cast<double>(mat_S(u_last, u_nxt));
            double e = static_cast<double>(mat_R(u_last, u_nxt));
            int nm = m | (1 << nxt);
            if (nm == FULL_E && next_out >= 0) {
              g += static_cast<double>(mat_S(u_nxt, next_out));
              e += static_cast<double>(mat_R(u_nxt, next_out));
            }
            double val = cur_v + wG * g - wE * e - wC * static_cast<double>(c);
            if (val > dp[nm][nxt]) {
              dp[nm][nxt] = val;
              dp_cost[nm][nxt] = nc;
              par[nm][nxt] = static_cast<int8_t>(last);
            }
          }
        }
      }
      int best_last = -1;
      double best_val = -1e30;
      for (int last = 0; last < K; ++last) {
        if (dp[FULL_E][last] > best_val) { best_val = dp[FULL_E][last]; best_last = last; }
      }
      if (best_last == -1) return false;
      out_wcost = dp_cost[FULL_E][best_last];
      int m = FULL_E, cur = best_last;
      for (int s = K - 1; s >= 0; --s) {
        out_ord[s] = sub[cur];
        int p = par[m][cur];
        m ^= (1 << cur);
        cur = p;
      }
      return true;
    };

    auto run_solve = [&](double c_mult, bool cap_budget, int out_ord[24], i128& out_wcost) -> bool {
      if (beam_w <= 0 && K <= 12) return run_exact(c_mult, cap_budget, out_ord, out_wcost);
      return run_beam(c_mult, cap_budget, out_ord, out_wcost);
    };

    int order_idx[24], best_ord[24];
    i128 wcost = 0;
    if (!run_solve(1.0, false, order_idx, wcost)) return false;

    i64 old_win_G = 0, old_win_E = 0;
    if (prev_out >= 0) { old_win_G += mat_S(prev_out, sub[0]); old_win_E += mat_R(prev_out, sub[0]); }
    for (int s = 0; s + 1 < K; ++s) { old_win_G += mat_S(sub[s], sub[s + 1]); old_win_E += mat_R(sub[s], sub[s + 1]); }
    if (next_out >= 0) { old_win_G += mat_S(sub[K - 1], next_out); old_win_E += mat_R(sub[K - 1], next_out); }

    double old_pts = compute_points(cur_G_m, cur_E_m, cur_cost);
    double best_new_pts = old_pts;
    bool have_cand = false;

    auto eval_ord = [&](const int cand_o[24], i128 wc) {
      bool same = true;
      for (int s = 0; s < K; ++s) if (pi[L + s] != cand_o[s]) { same = false; break; }
      if (same || wc > win_budget) return;
      i64 ng_w = 0, ne_w = 0;
      if (prev_out >= 0) { ng_w += mat_S(prev_out, cand_o[0]); ne_w += mat_R(prev_out, cand_o[0]); }
      for (int s = 0; s + 1 < K; ++s) { ng_w += mat_S(cand_o[s], cand_o[s + 1]); ne_w += mat_R(cand_o[s], cand_o[s + 1]); }
      if (next_out >= 0) { ng_w += mat_S(cand_o[K - 1], next_out); ne_w += mat_R(cand_o[K - 1], next_out); }
      i64 new_G = cur_G_m + (ng_w - old_win_G);
      i64 new_E = cur_E_m + (ne_w - old_win_E);
      i128 new_C = cur_cost + (wc - win_old_cost);
      if (new_C <= B) {
        double npts = compute_points(new_G, new_E, new_C);
        if (npts > best_new_pts + 1e-13) {
          best_new_pts = npts;
          for (int s = 0; s < K; ++s) best_ord[s] = cand_o[s];
          have_cand = true;
        }
      }
    };

    if (wcost <= win_budget) {
      eval_ord(order_idx, wcost);
    } else {
      static const double mults[] = {1.5, 4.0, 16.0, 1024.0};
      for (double cm : mults) if (run_solve(cm, true, order_idx, wcost)) eval_ord(order_idx, wcost);
    }

    if (!have_cand) return false;
    for (int s = 0; s < K; ++s) pi[L + s] = best_ord[s];
    rebuild_aux();
    record_best();
    return true;
  }


  // ===================== SEGMENT REVERSAL (asymmetric 2-opt) =====================
  // A reversal of [i, j] flips every internal arc, so both the gain/risk terms and
  // the token-cost term move.  All three deltas are accumulated in O(1) per
  // extension of j, so a full (i, j) scan is O(N * maxL).
  struct RevAcc {
    int i = 0, j = -1;
    i64 dG = 0, dE = 0;
    i128 dCost = 0;
    i128 sumPin = 0, sumO = 0;
    int needL = -1, needR = 1 << 30;  // j must lie in [needL, needR]
    bool dag_ok = true;
  };

  inline void rev_reset(RevAcc& a, int i) {
    a.i = i;
    a.j = i;
    a.dG = 0;
    a.dE = 0;
    a.dCost = 0;
    a.sumPin = pin[pi[i]];
    a.sumO = O[pi[i]];
    a.needL = prop_l[pi[i]];          // j >= prop_l[u_t] + t  (t = 0 here)
    a.needR = prop_r[pi[i]];
    a.dag_ok = true;
  }

  // extend the segment to include position j (must be called with j = a.j + 1)
  inline void rev_extend(RevAcc& a, int j) {
    int t = j - a.i;
    int w = pi[j];
    int prev = pi[j - 1];
    a.dG += static_cast<i64>(mat_S(w, prev)) - mat_S(prev, w);
    a.dE += static_cast<i64>(mat_R(w, prev)) - mat_R(prev, w);
    a.dCost += static_cast<i128>(O[w]) * a.sumPin - static_cast<i128>(pin[w]) * a.sumO;
    a.sumPin += pin[w];
    a.sumO += O[w];
    a.j = j;
    a.needL = max(a.needL, prop_l[w] + t);
    a.needR = min(a.needR, prop_r[w] + t);
    if (a.dag_ok) {
      for (int p : rev_adj[w]) {
        int pp = pos[p];
        if (pp >= a.i && pp <= j) { a.dag_ok = false; break; }
      }
      if (a.dag_ok) {
        for (int v : adj[w]) {
          int pv = pos[v];
          if (pv >= a.i && pv <= j) { a.dag_ok = false; }
        }
      }
    }
  }

  inline bool rev_feasible(const RevAcc& a, int j) const {
    return a.dag_ok && j >= a.needL && j <= a.needR;
  }

  inline void rev_delta_full(const RevAcc& a, int j, i64& dG, i64& dE, i128& dC) const {
    dG = a.dG;
    dE = a.dE;
    dC = a.dCost;
    if (a.i > 0) {
      int p = pi[a.i - 1], u = pi[a.i], v = pi[j];
      dG += static_cast<i64>(mat_S(p, v)) - mat_S(p, u);
      dE += static_cast<i64>(mat_R(p, v)) - mat_R(p, u);
    }
    if (j + 1 < N) {
      int u = pi[a.i], v = pi[j], nx = pi[j + 1];
      dG += static_cast<i64>(mat_S(u, nx)) - mat_S(v, nx);
      dE += static_cast<i64>(mat_R(u, nx)) - mat_R(v, nx);
    }
  }

  void apply_reverse(int i, int j, i64 dG, i64 dE, i128 dC) {
    for (int a = i, b = j; a < b; ++a, --b) {
      int t = pi[a];
      pi[a] = pi[b];
      pi[b] = t;
    }
    update_prefix_range(i, j);
    cur_G_m += dG;
    cur_E_m += dE;
    cur_cost += dC;
    for (int k = i; k <= j; ++k) refresh_deg_bounds(pi[k]);
  }

  // Deterministic best-improvement reversal sweep over every (i, j).
  bool best_reversal_pass(double deadline_sec, int max_len = 0) {
#ifdef V13_ENABLE_REV
    if (N < 3) return false;
    bool any = false;
    if (max_len <= 0) max_len = is_tour_regime ? N : max(24, N / 2);
    for (int pass = 0; pass < 2 && timer.elapsed() < deadline_sec; ++pass) {
      bool imp = false;
      double base_pts = compute_points(cur_G_m, cur_E_m, cur_cost);
      for (int i = 0; i < N - 1 && timer.elapsed() < deadline_sec; ++i) {
        RevAcc a;
        rev_reset(a, i);
        int lim = min(N - 1, i + max_len - 1);
        double best_pts = base_pts;
        int bj = -1;
        i64 bdG = 0, bdE = 0;
        i128 bdC = 0;
        for (int j = i + 1; j <= lim; ++j) {
          rev_extend(a, j);
          if (!rev_feasible(a, j)) continue;
          i64 dG, dE;
          i128 dC;
          rev_delta_full(a, j, dG, dE, dC);
          if (cur_cost + dC > B) continue;
          double pts = compute_points(cur_G_m + dG, cur_E_m + dE, cur_cost + dC);
          if (pts > best_pts + 1e-12) {
            best_pts = pts;
            bj = j;
            bdG = dG;
            bdE = dE;
            bdC = dC;
          }
        }
        if (bj != -1) {
          apply_reverse(i, bj, bdG, bdE, bdC);
          record_best();
          imp = true;
          any = true;
          base_pts = best_pts;
        }
      }
      if (!imp) break;
    }
    return any;
#else
    return false;
#endif
  }

  // Random reversal trial used inside the SA waves.
  bool sa_try_reverse(double pen_lambda, double T, double cost_mult) {
#ifdef V13_ENABLE_REV
    if (N < 3) return false;
    int maxL = is_tour_regime ? max(8, N / 3) : 28;
    maxL = min(maxL, N - 1);
    if (maxL < 2) return false;
    int i = rng.next_int(0, N - 2);
    int L = 2 + (rng.next_int(0, 99) < 70 ? rng.next_int(0, min(7, maxL - 2))
                                          : rng.next_int(0, maxL - 2));
    if (L < 2) L = 2;
    int j = i + L - 1;
    if (j >= N) return false;
    RevAcc a;
    rev_reset(a, i);
    for (int k = i + 1; k <= j; ++k) rev_extend(a, k);
    if (!rev_feasible(a, j)) return false;
    i64 dG, dE;
    i128 dC;
    rev_delta_full(a, j, dG, dE, dC);
    double new_obj = compute_sa_obj(cur_G_m + dG, cur_E_m + dE, cur_cost + dC, pen_lambda, cost_mult);
    double cur_obj = compute_sa_obj(cur_G_m, cur_E_m, cur_cost, pen_lambda, cost_mult);
    double delta = new_obj - cur_obj;
    if (delta >= 0.0 || (delta > -14.0 * T && rng.next_double() < exp(delta / T))) {
      apply_reverse(i, j, dG, dE, dC);
      return true;
    }
    return false;
#else
    return false;
#endif
  }

  // ===================== EXACT FRONTIER DP FOR NARROW WINDOWS =====================
  // At position k only agents with prop_l[i] <= k <= prop_r[i] can be placed, and
  // every agent with prop_r[i] < k is already placed.  When the active window is
  // small the whole feasible set is enumerable by a label-setting DP over
  // (position, mask of already-placed agents inside the window, last agent), with a
  // Pareto set of (cost, G, E) labels per state.  The label cap makes it a beam over
  // Pareto labels; several cost prices lambda are run and the best true-score output
  // is kept, which recovers most of the exactness at a fraction of the cost.
  struct NwLab {
    double f;
    i64 cost;
    i32 g;
    i32 e;
    i32 par_state;
    i16 par_lab;
    i16 u;
  };
  struct NwState {
    u32 mask;
    i16 last;
    i16 cnt;
    i32 off;
  };

  bool narrow_window_dp_impl(double lam, vector<int>& out_perm, int LAB, long& tot_labels) {
    if (N < 4 || N > 640) return false;
    vector<int> act_cnt(N + 1, 0);
    int W = 0;
    for (int i = 0; i < N; ++i) {
      if (prop_l[i] < 0 || prop_r[i] >= N) return false;
      for (int k = prop_l[i]; k <= prop_r[i]; ++k) {
        act_cnt[k]++;
        W = max(W, act_cnt[k]);
      }
    }
    if (W > 9) return false;

    // forced_O[k] = sum of O over agents with prop_r < k (already placed before k)
    vector<i128> forced_O(N + 1, 0);
    {
      vector<i128> by_r(N + 1, 0);
      for (int i = 0; i < N; ++i) by_r[prop_r[i]] += O[i];
      i128 acc = 0;
      for (int k = 0; k < N; ++k) {
        forced_O[k] = acc;
        acc += by_r[k];
      }
      forced_O[N] = acc;
    }

    vector<vector<int>> A(N + 1);
    for (int i = 0; i < N; ++i) {
      for (int k = prop_l[i]; k <= prop_r[i]; ++k) A[k].push_back(i);
    }
    for (int k = 0; k < N; ++k) {
      if (A[k].empty()) return false;
      sort(A[k].begin(), A[k].end());
    }

    vector<vector<NwState>> states(N + 1);
    vector<vector<NwLab>> labs(N + 1);
    const double lamC = lam / static_cast<double>(B);

    states[0].push_back({0u, -1, 1, 0});
    {
      NwLab l0;
      l0.f = (U_val > 0.0) ? log(max(1e-18, static_cast<double>(Q_sum_m) * 0.001)) : 0.0;
      l0.cost = 0;
      l0.g = 0;
      l0.e = 0;
      l0.par_state = -1;
      l0.par_lab = -1;
      l0.u = -1;
      labs[0].push_back(l0);
    }

    for (int k = 0; k < N; ++k) {
      if (states[k].empty()) return false;
      const vector<int>& avp = A[k];
      const vector<int>& av = A[k + 1];
      const int aszp = static_cast<int>(avp.size());
      const int asz = static_cast<int>(av.size());
      vector<int> prev_idx(asz, -1);
      for (int b = 0; b < asz; ++b) {
        for (int a = 0; a < aszp; ++a) if (avp[a] == av[b]) { prev_idx[b] = a; break; }
      }
      unordered_map<int, int> key_to_state;
      key_to_state.reserve(static_cast<size_t>(1 << asz) * (asz + 1));
      vector<vector<NwLab>> build;
      vector<NwState> nstates;

      for (int si = 0; si < static_cast<int>(states[k].size()); ++si) {
        const NwState& st = states[k][si];
        if (st.cnt == 0) continue;
        u32 mask = st.mask;
        int last = st.last;
        int forced_cnt = 0, forced_u = -1;
        for (int a = 0; a < aszp; ++a) {
          if (!(mask & (1u << a)) && prop_r[avp[a]] == k) { forced_cnt++; forced_u = avp[a]; }
        }
        if (forced_cnt > 1) continue;
        i128 prefO = forced_O[k];
        for (int a = 0; a < aszp; ++a) if (mask & (1u << a)) prefO += O[avp[a]];

        for (int a = 0; a < aszp; ++a) {
          if (mask & (1u << a)) continue;
          int u = avp[a];
          if (forced_cnt == 1 && u != forced_u) continue;
          bool ok = true;
          for (int p : rev_adj[u]) {
            if (prop_r[p] < k) continue;
            int pa = -1;
            for (int q = 0; q < aszp; ++q) if (avp[q] == p) { pa = q; break; }
            if (pa < 0 || !(mask & (1u << pa))) { ok = false; break; }
          }
          if (!ok) continue;
          i128 c = static_cast<i128>(pin[u]) * (L0 + prefO) + static_cast<i128>(pout[u]) * O[u];
          u32 nmask = 0;
          for (int b = 0; b < asz; ++b) {
            int pidx = prev_idx[b];
            if (av[b] == u) { nmask |= (1u << b); continue; }
            if (pidx >= 0 && (mask & (1u << pidx))) nmask |= (1u << b);
          }
          int key = static_cast<int>(nmask) * 2048 + (u + 1);
          int nsi;
          auto it = key_to_state.find(key);
          if (it != key_to_state.end()) {
            nsi = it->second;
          } else {
            nsi = static_cast<int>(nstates.size());
            key_to_state[key] = nsi;
            nstates.push_back({nmask, static_cast<i16>(u), 0, 0});
            build.emplace_back();
          }
          vector<NwLab>& dst = build[nsi];
          int ls = st.off, le = st.off + st.cnt;
          for (int q = ls; q < le; ++q) {
            const NwLab& src = labs[k][q];
            i64 ncost = src.cost + static_cast<i64>(c);
            if (ncost > B) continue;
            int ng = src.g, ne = src.e;
            if (last >= 0) { ng += mat_S(last, u); ne += mat_R(last, u); }
            double qg = static_cast<double>(Q_sum_m + ng) * 0.001;
            double nf = ((U_val > 0.0) ? log(max(1e-18, qg)) : 0.0) -
                        lamC * static_cast<double>(ncost) -
                        0.002 * (static_cast<double>(ne) * 0.001);
            bool dominated = false;
            for (const auto& d : dst) {
              if (d.cost <= ncost && d.g >= ng && d.e <= ne) { dominated = true; break; }
            }
            if (dominated) continue;
            int w = 0;
            for (int t = 0; t < static_cast<int>(dst.size()); ++t) {
              if (ncost <= dst[t].cost && ng >= dst[t].g && ne <= dst[t].e) continue;
              if (w != t) dst[w] = dst[t];
              ++w;
            }
            dst.resize(w);
            if (static_cast<int>(dst.size()) >= LAB) {
              int worst = 0;
              for (int t = 1; t < static_cast<int>(dst.size()); ++t) if (dst[t].f < dst[worst].f) worst = t;
              if (nf <= dst[worst].f) continue;
              dst.erase(dst.begin() + worst);
            }
            NwLab nl;
            nl.f = nf;
            nl.cost = ncost;
            nl.g = ng;
            nl.e = ne;
            nl.par_state = si;
            nl.par_lab = static_cast<i16>(q - ls);
            nl.u = static_cast<i16>(u);
            dst.push_back(nl);
          }
        }
      }
      if (nstates.empty()) return false;
      int off = 0;
      for (int s = 0; s < static_cast<int>(nstates.size()); ++s) {
        nstates[s].off = off;
        nstates[s].cnt = static_cast<i16>(build[s].size());
        for (const auto& l : build[s]) labs[k + 1].push_back(l);
        off += static_cast<int>(build[s].size());
      }
      states[k + 1] = std::move(nstates);
      tot_labels += static_cast<long>(labs[k + 1].size());
      if (tot_labels > 4000000L) return false;
      if (timer.elapsed() > 2.4) return false;
    }

    int best_state = -1, best_lab = -1;
    double best_f = -1e30;
    for (int s = 0; s < static_cast<int>(states[N].size()); ++s) {
      if (states[N][s].mask != 0u || states[N][s].cnt == 0) continue;
      for (int q = states[N][s].off; q < states[N][s].off + states[N][s].cnt; ++q) {
        if (labs[N][q].f > best_f) { best_f = labs[N][q].f; best_state = s; best_lab = q - states[N][s].off; }
      }
    }
    if (best_state < 0) return false;

    out_perm.assign(N, 0);
    int si = best_state, li = best_lab;
    for (int k = N; k >= 1; --k) {
      int flat = states[k][si].off + li;
      const NwLab& lb = labs[k][flat];
      out_perm[k - 1] = lb.u;
      if (k == 1) break;
      si = lb.par_state;
      li = lb.par_lab;
    }
    vector<int> ppos(N, -1);
    for (int k = 0; k < N; ++k) {
      int u = out_perm[k];
      if (u < 0 || u >= N || ppos[u] != -1) return false;
      ppos[u] = k;
      if (k < prop_l[u] || k > prop_r[u]) return false;
    }
    for (int u = 0; u < N; ++u) {
      for (int v : adj[u]) if (ppos[u] >= ppos[v]) return false;
    }
    i128 c;
    i64 g, e;
    full_eval(out_perm, c, g, e);
    if (c > B) return false;
    return true;
  }

  // Run the frontier DP at several cost prices and keep the best true-score tour.
  bool narrow_window_dp() {
#ifndef V13_NO_DP
    int W = 0;
    {
      vector<int> cnt(N + 1, 0);
      for (int i = 0; i < N; ++i) {
        for (int k = prop_l[i]; k <= prop_r[i]; ++k) {
          if (k < 0 || k >= N) return false;
          cnt[k]++;
          W = max(W, cnt[k]);
        }
      }
    }
    if (W > 9) return false;
    int LAB = (W >= 8) ? 4 : ((W >= 6) ? 6 : 8);
    if (const char* e = getenv("V13_LAB")) { int v = atoi(e); if (v > 0) LAB = v; }
    static const double lams[] = {0.45, 0.7, 1.0, 1.4, 1.9, 2.6, 3.5};
    double best_pts = -1.0;
    vector<int> best_perm, cand;
    for (int t = 0; t < 7; ++t) {
      if (timer.elapsed() > 2.6) break;
      long labels = 0;
      cand.clear();
      if (!narrow_window_dp_impl(lams[t], cand, LAB, labels)) continue;
      i128 c;
      i64 g, e;
      full_eval(cand, c, g, e);
      double pts = compute_points(g, e, c);
      if (pts > best_pts) { best_pts = pts; best_perm = cand; }
    }
    if (best_perm.empty()) return false;
    pi = best_perm;
    rebuild_aux();
    record_best(true);
    if (getenv("V13_DEBUG")) fprintf(stderr, "[v13] dp W=%d LAB=%d pts=%.6f\n", W, LAB, best_points);
    return true;
#else
    return false;
#endif
  }


  void local_polish(int max_passes = 4, double deadline_sec = 3.84) {
    for (int pass = 0; pass < max_passes && timer.elapsed() < deadline_sec; ++pass) {
      bool improved = false;
      for (int k = 0; k + 1 < N && timer.elapsed() < deadline_sec; ++k) {
        if (!can_adj_swap(k)) continue;
        i64 dG_m, dE_m;
        i128 dCost;
        adj_swap_delta(k, dG_m, dE_m, dCost);
        if (cur_cost + dCost > B) continue;
        if (compute_points(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost) >
            compute_points(cur_G_m, cur_E_m, cur_cost) + 1e-13) {
          apply_adj_swap(k, dG_m, dE_m, dCost);
          improved = true;
        }
      }
      if (!improved) break;
    }
    record_best();
  }

  void lns_window(int L, int R_idx) {
    int len = R_idx - L + 1;
    if (len < 3) return;
    vector<int> sub(pi.begin() + L, pi.begin() + R_idx + 1);
    vector<int> indeg(len, 0);
    for (int a = 0; a < len; ++a) {
      for (int b = 0; b < len; ++b) if (a != b && edge_uv(sub[a], sub[b])) indeg[b]++;
    }
    vector<uint8_t> used(len, 0);
    vector<int> rebuilt;
    rebuilt.reserve(len);
    int prev_u = (L > 0) ? pi[L - 1] : -1;
    int next_u = (R_idx + 1 < N) ? pi[R_idx + 1] : -1;

    double wG = (U_val > 0.0) ? (0.001 / max(1e-6, static_cast<double>(Q_sum_m + cur_G_m) * 0.001)) : 0.0;
    double wE = 0.002 * 0.001;
    double wC = 1.0 / static_cast<double>(B);
    i128 ctx = L0 + P_O[L];

    for (int step = 0; step < len; ++step) {
      int pos_k = L + step, best_idx = -1;
      double best_sc = -1e30;
      bool urgent = false;
      for (int a = 0; a < len; ++a) {
        if (!used[a] && indeg[a] == 0 && pos_k >= prop_l[sub[a]] && pos_k <= prop_r[sub[a]] &&
            prop_r[sub[a]] == pos_k) {
          best_idx = a; urgent = true; break;
        }
      }
      if (!urgent) {
        for (int a = 0; a < len; ++a) {
          if (used[a] || indeg[a] > 0) continue;
          int u = sub[a];
          if (pos_k < prop_l[u] || pos_k > prop_r[u]) continue;
          double sc = 0.0;
          if (prev_u >= 0) sc += wG * mat_S(prev_u, u) - wE * mat_R(prev_u, u);
          if (step == len - 1 && next_u >= 0) sc += wG * mat_S(u, next_u) - wE * mat_R(u, next_u);
          i128 c = static_cast<i128>(pin[u]) * ctx + static_cast<i128>(pout[u]) * O[u];
          sc -= wC * static_cast<double>(c);
          sc += 0.0002 * rng.next_double();
          if (sc > best_sc) { best_sc = sc; best_idx = a; }
        }
      }
      if (best_idx == -1) return;
      int chosen = sub[best_idx];
      used[best_idx] = 1;
      rebuilt.push_back(chosen);
      prev_u = chosen;
      ctx += O[chosen];
      for (int b = 0; b < len; ++b) if (!used[b] && edge_uv(chosen, sub[b])) indeg[b]--;
    }

    vector<int> saved = pi;
    for (int s = 0; s < len; ++s) pi[L + s] = rebuilt[s];
    rebuild_aux();
    if (cur_cost > B) { pi = std::move(saved); rebuild_aux(); }
    else { record_best(); }
  }

  double calibrate_local_temp(double pen_lambda) {
    vector<double> deltas;
    deltas.reserve(160);
    double base_obj = compute_sa_obj(cur_G_m, cur_E_m, cur_cost, pen_lambda);
    for (int t = 0; t < 160; ++t) {
      if (t & 1) {
        int k = rng.next_int(0, N - 2);
        if (can_adj_swap(k)) {
          i64 dG_m, dE_m;
          i128 dCost;
          adj_swap_delta(k, dG_m, dE_m, dCost);
          double d = abs(compute_sa_obj(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost, pen_lambda) - base_obj);
          if (d > 1e-12) deltas.push_back(d);
        }
      } else {
        int i = rng.next_int(0, N - 1);
        int lo = max(prop_l[pi[i]], i - 20), hi = min(prop_r[pi[i]], i + 20);
        if (lo < hi) {
          int j = rng.next_int(lo, hi);
          if (can_shift(i, j)) {
            i64 dG_m, dE_m;
            i128 dCost;
            shift_delta(i, j, dG_m, dE_m, dCost);
            double d = abs(compute_sa_obj(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost, pen_lambda) - base_obj);
            if (d > 1e-12) deltas.push_back(d);
          }
        }
      }
    }
    if (deltas.empty()) return 0.005;
    nth_element(deltas.begin(), deltas.begin() + deltas.size() / 2, deltas.end());
    return clamp(deltas[deltas.size() / 2] * 2.5, 2e-4, 0.025);
  }

 public:
  SolverV13() : timer(3.84), rng(202612180230ULL) {}

  void read_input() {
    N = FastIO::read_int();
    if (N <= 0) return;
    L0 = FastIO::read_ll();
    B = FastIO::read_ll();

    Q_m.resize(N);
    O.resize(N);
    pin.resize(N);
    pout.resize(N);
    Q_sum_m = 0;
    for (int i = 0; i < N; ++i) {
      Q_m[i] = FastIO::read_milli();
      O[i] = FastIO::read_ll();
      pin[i] = FastIO::read_ll();
      pout[i] = FastIO::read_ll();
      Q_sum_m += Q_m[i];
    }
    Q_val = static_cast<double>(Q_sum_m) * 0.001;
    U_val = Q_val + 100.0 * (N - 1);

    S_m.resize(N * N);
    R_m.resize(N * N);
    for (int i = 0; i < N * N; ++i) S_m[i] = FastIO::read_milli();
    for (int i = 0; i < N * N; ++i) R_m[i] = FastIO::read_milli();

    M = FastIO::read_int();
    adj.assign(N, {});
    rev_adj.assign(N, {});
    has_edge.assign(N * N, 0);
    for (int e = 0; e < M; ++e) {
      int u = FastIO::read_int() - 1;
      int v = FastIO::read_int() - 1;
      adj[u].push_back(v);
      rev_adj[v].push_back(u);
      has_edge[u * N + v] = 1;
    }

    orig_l.resize(N);
    orig_r.resize(N);
    for (int i = 0; i < N; ++i) {
      orig_l[i] = FastIO::read_int() - 1;
      orig_r[i] = FastIO::read_int() - 1;
    }

    pi.resize(N);
    pos.resize(N);
    min_succ_pos.resize(N);
    max_pred_pos.resize(N);
    P_O.assign(N + 1, 0);
    P_pin.assign(N + 1, 0);
    pen.assign(N * N, 0);
    W_edge.assign(N * N, 0.0);
  }

  void solve() {
    read_input();
    if (N <= 0) return;
    if (N == 1) { cout << "1\n"; return; }

    propagate_constraints();

#ifndef V13_NO_DP
    // Frontier DP when the position windows leave a thin feasible set: it gives
    // either the exact optimum (small windows) or one more strong seed; the search
    // below keeps whichever point scores best.  // V13_SECANT_APPLIED
    narrow_window_dp();
#endif

    // Phase 1A: Multi-Gamma Asymmetric Cycle Cover + Karp-Steele Patching + Reduced-Cost Candidates
    run_cycle_cover_and_candidates(is_tour_regime ? max(0.42, timer.elapsed() + 0.30) : max(0.11, timer.elapsed() + 0.08));

    // Phase 1B: Heavy-Chain Starts + Bidirectional WSPT-Regret Beam Search
    struct Config { double wspt, col, risk, edf, hc, noise; };
    Config cfgs[] = {
        {10.0, 0.0, 0.0, 1.0, 0.0, 0.0},
        {3.0,  2.0, 0.3, 1.5, 6.0, 0.0},
        {1.0,  1.5, 0.2, 2.0, 4.0, 0.0},
        {0.2,  4.0, 0.5, 1.5, 5.0, 0.0},
        {0.0,  0.0, 0.0, 10.0, 0.5, 0.01},
        {5.0,  1.5, 0.5, 1.5, 3.0, 0.5},
    };
    vector<int> cand;
    double greedy_end = timer.elapsed() + 0.04;
    for (int s = 0; s < 6 && timer.elapsed() < greedy_end; ++s) {
      const auto& cfg = cfgs[s];
      if (build_initial(cfg.wspt, cfg.col, cfg.risk, cfg.edf, cfg.hc, cfg.noise, cand)) {
        pi = std::move(cand);
        rebuild_aux();
        if (cur_cost > B) repair_budget(0.012);
        if (cur_cost <= B) {
          push_tour_pool(pi, compute_points(cur_G_m, cur_E_m, cur_cost));
          record_best();
        }
      }
    }

    run_bidir_beam_search(is_tour_regime ? min(0.42, timer.elapsed() + 0.22) : max(0.48, timer.elapsed() + 0.34));

    if (!has_feasible) {
      for (int s = 0; s < 12 && !has_feasible; ++s) {
        const auto& cfg = cfgs[s % 6];
        if (build_initial(cfg.wspt, cfg.col, cfg.risk, cfg.edf, cfg.hc, cfg.noise + 1.5, cand)) {
          pi = std::move(cand);
          rebuild_aux();
          if (cur_cost > B) repair_budget(0.03);
          if (cur_cost <= B) record_best(true);
        }
      }
    }
    if (!has_feasible) {
      pi = topo_order;
      rebuild_aux();
      repair_budget(0.35);
      record_best(true);
      if (!has_feasible) {
        best_pi = pi;
        best_cost = cur_cost;
        best_G_m = cur_G_m;
        best_E_m = cur_E_m;
        best_points = 0.0;
        has_feasible = true;
      }
    }

    if (N <= 18) {
      pi = best_pi;
      rebuild_aux();
      solve_exact_small(1.0);
      solve_exact_small(1.0);
      unbounded_block_reloc(1.0, false, min(1.0, timer.elapsed() + 0.05), 2);
      local_polish(4, min(1.2, timer.elapsed() + 0.05));
    } else {
      // Sort tour_pool descending by points so highest-quality tours are polished/crossed first
      sort(tour_pool.begin(), tour_pool.end(),
           [](const auto& a, const auto& b) { return a.first > b.first; });

      // Phase 1C: Unbounded Dinkelbach Tour Polish + Non-Adj 2-Block Swap + True Directed EAX
      if (is_tour_regime) {
        int max_tp = min(3, static_cast<int>(tour_pool.size()));
        for (int ti = 0; ti < max_tp && timer.elapsed() < 1.44; ++ti) {
          pi = tour_pool[ti].second;
          rebuild_aux();
          if (cur_cost <= B) {
            unbounded_block_reloc(1.0, false, min(1.44, timer.elapsed() + 0.34), 3);
            tour_pool[ti].first = compute_points(cur_G_m, cur_E_m, cur_cost);
            tour_pool[ti].second = pi;
            record_best(true);
          }
        }
        pi = best_pi;
        rebuild_aux();
        nonadj_block_swap(1.52, 8, 120);
        for (size_t ti = 0; ti < tour_pool.size() && timer.elapsed() < 1.66; ++ti) {
          if (count_shared_arcs(best_pi, tour_pool[ti].second) < N - 6) {
            eax_crossover(best_pi, tour_pool[ti].second, static_cast<int>(ti % 3), 1.66);
          }
        }
      } else {
        double p1c_e1 = min(0.60, timer.elapsed() + 0.06);
        pi = best_pi;
        rebuild_aux();
        unbounded_block_reloc(1.0, false, p1c_e1, 1, 0.0, 48, 160);
        double p1c_e2 = min(0.66, timer.elapsed() + 0.05);
        for (size_t ti = 0; ti < min<size_t>(3, tour_pool.size()) && timer.elapsed() < p1c_e2; ++ti) {
          if (count_shared_arcs(best_pi, tour_pool[ti].second) < N - 6) {
            eax_crossover(best_pi, tour_pool[ti].second, static_cast<int>(ti % 3), p1c_e2);
          }
        }
      }

      // Phase 2 (0.88s -> 2.75s): Regime-Adaptive Dynasearch-Interleaved SA (NO try_2opt reversals!)
      double gls_alpha = 5e-4;
      u64 iter = 0;
      auto run_sa_wave = [&](double wave_end, double T_lo_ratio, double T_scale, bool reset_to_wave,
                             double cost_mult = 1.0) {
        double sa_start = timer.elapsed();
        if (sa_start >= wave_end) return;
        double pen_lambda = 10.0;
        double T_start = max(2e-4, calibrate_local_temp(pen_lambda) * T_scale);
        gls_alpha = clamp(T_start * 0.25, 1e-4, 2e-3);
        double T_end = max(1e-6, T_start * T_lo_ratio);
        double T = T_start;
        double cur_obj = compute_sa_obj(cur_G_m, cur_E_m, cur_cost, pen_lambda, cost_mult);
        u64 last_lns = iter;
        int span_shift = max(45, N / 2);
        vector<int> wave_best_pi = pi;
        double wave_best_pts = (cur_cost <= B) ? compute_points(cur_G_m, cur_E_m, cur_cost) : -1.0;

        auto upd_wave = [&]() {
          if (cur_cost <= B) {
            double pts = compute_points(cur_G_m, cur_E_m, cur_cost);
            if (pts > wave_best_pts) {
              wave_best_pts = pts;
              wave_best_pi = pi;
            }
          }
          record_best();
        };

        while (true) {
          if ((iter & 511ULL) == 0) {
            double el = timer.elapsed();
            if (el >= wave_end) break;
            double progress = min(1.0, max(0.0, (el - sa_start) / max(0.05, wave_end - sa_start)));
            T = T_start * pow(T_end / T_start, progress);
            double rho_max = (has_feasible && static_cast<double>(best_cost) > 0.96 * static_cast<double>(B)) ? 190.0 : 990.0;
            pen_lambda = 10.0 + rho_max * progress * progress;
            cur_obj = compute_sa_obj(cur_G_m, cur_E_m, cur_cost, pen_lambda, cost_mult);
            if ((iter & 2047ULL) == 0 && cur_cost <= B) {
              update_diverse_pools(pi, cur_G_m, cur_E_m, cur_cost, compute_points(cur_G_m, cur_E_m, cur_cost));
            }
          }
          iter++;

          double mv = rng.next_double();
          if (mv < 0.24) {
            int k = rng.next_int(0, N - 2);
            if (can_adj_swap(k)) {
              i64 dG_m, dE_m;
              i128 dCost;
              adj_swap_delta(k, dG_m, dE_m, dCost);
              double new_obj = compute_sa_obj(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost, pen_lambda, cost_mult);
              double delta = new_obj - cur_obj;
              if (delta >= 0.0 || (delta > -14.0 * T && rng.next_double() < exp(delta / T))) {
                apply_adj_swap(k, dG_m, dE_m, dCost);
                cur_obj = new_obj;
                upd_wave();
              }
            }
          } else if (mv < 0.48) {
            int i = rng.next_int(0, N - 1);
            int u = pi[i];
            bool use_succ = (rng.next_double() < 0.5);
            bool use_pure = is_tour_regime ? (rng.next_double() < 0.5) : true;
            const auto& plist = use_pure ? (use_succ ? top_succ[u] : top_pred[u])
                                         : (use_succ ? cand_succ[u] : cand_pred[u]);
            if (!plist.empty()) {
              int c_lim = min(static_cast<int>(plist.size()), is_tour_regime ? 20 : 14);
              int v = plist[rng.next_int(0, c_lim - 1)];
              int pv = pos[v];
              int j = use_succ ? (pv > i ? pv - 1 : pv) : (pv < i ? pv + 1 : pv);
              if (j >= 0 && j < N && can_shift(i, j)) {
                i64 dG_m, dE_m;
                i128 dCost;
                shift_delta(i, j, dG_m, dE_m, dCost);
                double new_obj = compute_sa_obj(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost, pen_lambda, cost_mult);
                double delta = new_obj - cur_obj;
                if (delta >= 0.0 || (delta > -14.0 * T && rng.next_double() < exp(delta / T))) {
                  apply_shift(i, j, dG_m, dE_m, dCost);
                  cur_obj = new_obj;
                  upd_wave();
                }
              }
            }
          } else if (mv < 0.68) {
            int i = rng.next_int(0, N - 1);
            int lo = max(prop_l[pi[i]], i - span_shift), hi = min(prop_r[pi[i]], i + span_shift);
            if (lo < hi) {
              int j = rng.next_int(lo, hi);
              if (can_shift(i, j)) {
                i64 dG_m, dE_m;
                i128 dCost;
                shift_delta(i, j, dG_m, dE_m, dCost);
                double new_obj = compute_sa_obj(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost, pen_lambda, cost_mult);
                double delta = new_obj - cur_obj;
                if (delta >= 0.0 || (delta > -14.0 * T && rng.next_double() < exp(delta / T))) {
                  apply_shift(i, j, dG_m, dE_m, dCost);
                  cur_obj = new_obj;
                  upd_wave();
                }
              }
            }
          } else if (mv < (is_tour_regime ? 0.84 : 0.88)) {
            int i = rng.next_int(0, N - 2);
            int j = rng.next_int(i + 1, N - 1);
            if (can_swap(i, j)) {
              i64 dG_m, dE_m;
              i128 dCost;
              swap_delta(i, j, dG_m, dE_m, dCost);
              double new_obj = compute_sa_obj(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost, pen_lambda, cost_mult);
              double delta = new_obj - cur_obj;
              if (delta >= 0.0 || (delta > -14.0 * T && rng.next_double() < exp(delta / T))) {
                apply_swap(i, j, dG_m, dE_m, dCost);
                cur_obj = new_obj;
                upd_wave();
              }
            }
          } else if (mv >= (is_tour_regime ? 0.955 : 0.945)) {
            // Segment reversal: flips every internal arc, O(L) delta, bitset-free
            // incremental DAG check.  Disabled with -DV13_NO_REV.
            sa_try_reverse(pen_lambda, T, cost_mult);
            if (cur_cost <= B) upd_wave();
            cur_obj = compute_sa_obj(cur_G_m, cur_E_m, cur_cost, pen_lambda, cost_mult);
          } else {
            // Block shift
            double rp = rng.next_double();
            int L = is_tour_regime
                        ? ((rp < 0.45) ? 2 : ((rp < 0.72) ? 3 : ((rp < 0.88) ? 4 : rng.next_int(5, 8))))
                        : ((rp < 0.55) ? 2 : ((rp < 0.85) ? 3 : 4));
            if (N > L) {
              int i = rng.next_int(0, N - L);
              int sp = is_tour_regime ? max(60, N / 3) : 40;
              int lo = max(0, i - sp), hi = min(N - L, i + sp);
              if (lo < hi) {
                int j = rng.next_int(lo, hi);
                if (can_block_shift(i, L, j)) {
                  i64 dG_m, dE_m;
                  i128 dCost;
                  block_shift_delta(i, L, j, dG_m, dE_m, dCost);
                  double new_obj = compute_sa_obj(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost, pen_lambda, cost_mult);
                  double delta = new_obj - cur_obj;
                  if (delta >= 0.0 || (delta > -14.0 * T && rng.next_double() < exp(delta / T))) {
                    apply_block_shift(i, L, j, dG_m, dE_m, dCost);
                    cur_obj = new_obj;
                    upd_wave();
                  }
                }
              }
            }
          }

          if (iter - last_lns >= 4096ULL) {
            last_lns = iter;
            if (timer.elapsed() >= wave_end) break;
            if (cur_cost > B || rng.next_double() < (reset_to_wave ? 0.20 : 0.28)) {
              pi = reset_to_wave ? wave_best_pi : best_pi;
              rebuild_aux();
              cur_obj = compute_sa_obj(cur_G_m, cur_E_m, cur_cost, pen_lambda, cost_mult);
            } else {
              double kick_r = rng.next_double();
              if (N >= 10 && kick_r < 0.65) {
                int k_lo = min(6, N / 3), k_hi = min(14, N / 3);
                if (scatter_lns(rng.next_int(k_lo, k_hi))) upd_wave();
              } else if (N >= 6) {
                int wlen = rng.next_int(4, min(N, 18));
                int L = rng.next_int(0, N - wlen);
                lns_window(L, L + wlen - 1);
                upd_wave();
              }
              cur_obj = compute_sa_obj(cur_G_m, cur_E_m, cur_cost, pen_lambda, cost_mult);
            }
          }
        }
      };

      vector<int> p1_best_pi = best_pi;
      if (is_tour_regime) {
        // Tour-dominated ATSP: chain-preserving SA + heavy EAX + unbounded 3-opt + non-adj 2-block swap
        pi = best_pi;
        rebuild_aux();
        run_sa_wave(2.04, 1e-4, 0.45, true);

        compound_dynasearch_loop(2, 2.20);
        pi = best_pi;
        rebuild_aux();
        unbounded_block_reloc(1.0, false, 2.34, 2);
        nonadj_block_swap(2.44, 8, 120);

        for (size_t ti = 0; ti < tour_pool.size() && timer.elapsed() < 2.56; ++ti) {
          eax_crossover(best_pi, tour_pool[ti].second, static_cast<int>(ti % 3), 2.56);
        }

        pi = best_pi;
        rebuild_aux();
        run_sa_wave(2.82, 1e-4, 0.30, false);
      } else {
        // Dense-DAG / Tight-Budget / WSPT-killer: full-energy 2-wave SA + Midpoint Dynasearch on BOTH Wave 1 and Beam winners
        pi = has_cc_feasible ? cc_best_pi : (has_div ? div_pi : best_pi);
        rebuild_aux();
        run_sa_wave(2.18, 1e-4, 1.0, true);

        compound_dynasearch_loop(2, 2.32);
        if (timer.elapsed() < 2.38) {
          pi = p1_best_pi;
          rebuild_aux();
          compound_dynasearch_loop(2, 2.44);
        }

        pi = best_pi;
        rebuild_aux();
        run_sa_wave(2.86, 1e-4, 1.0, false);
      }

      // Phase 2c: when the budget binds, price cost above its face value for one
      // extra wave.  The score itself always prices cost at 1/B, so a search that
      // only ever uses that price spends its budget on gains it cannot keep; the
      // wave's output is accepted only if it beats the true-score incumbent.
#ifdef V13_ENABLE_COST
      if (slack_ratio < 0.12 && timer.elapsed() < 2.92) {
        pi = best_pi;
        rebuild_aux();
        double cm = (slack_ratio < 0.05) ? 2.2 : 1.6;
        run_sa_wave(min(3.00, timer.elapsed() + 0.14), 1e-4, 0.7, false, cm);
      }
#endif

      // Phase 3 (2.82s -> 3.80s): Compound Dynasearch + True EAX + Multi-Lambda + NonAdj + Regret-2 + GLS + LKH Ejection + Scattered DP + POPMUSIC
      pi = best_pi;
      rebuild_aux();
      compound_dynasearch_loop(2, 2.95);

      if (timer.elapsed() < 3.05) {
        if (has_div) eax_crossover(best_pi, div_pi, 0, 3.05);
        if (has_edge_basin && timer.elapsed() < 3.05) eax_crossover(best_pi, edge_basin_pi, 1, 3.05);
        if (has_cc_feasible && timer.elapsed() < 3.05) eax_crossover(best_pi, cc_best_pi, 2, 3.05);
      }

      pi = best_pi;
      rebuild_aux();
      static const double lambdas[] = {0.82, 1.22};
      for (double lam : lambdas) {
        if (timer.elapsed() >= 3.16) break;
        pi = best_pi;
        rebuild_aux();
        unbounded_block_reloc(lam, false, 3.16, 1, 0.0, 1, 0);
        if (timer.elapsed() < 3.16) unbounded_block_reloc(lam, false, 3.16, 1, 0.0, 16, 120);
        if (timer.elapsed() < 3.16) unbounded_block_reloc(1.0, false, 3.16, 1, 0.0, 1, 0);
        if (timer.elapsed() < 3.16) unbounded_block_reloc(1.0, false, 3.16, 1);
        local_polish(2, 3.16);
      }

      pi = best_pi;
      rebuild_aux();
      nonadj_block_swap(3.24, 8, 110);

      for (int r = 0; r < 24 && N >= 12 && timer.elapsed() < 3.38; ++r) {
        int k_lo = min(18, max(4, N / 4)), k_hi = min(28, max(k_lo, N / 3));
        if (regret2_ruin_recreate(rng.next_int(k_lo, k_hi), r & 1)) {
          dynasearch_polish(1, 3.38);
        }
      }

      pi = best_pi;
      rebuild_aux();
      best_reversal_pass(3.42);
      pi = best_pi;
      rebuild_aux();
      gls_polish_phase(3.52, gls_alpha);

      pi = best_pi;
      rebuild_aux();
      ejection_chain_lkh(3.60);
      scattered_slot_dp_phase(3.68);

      // POPMUSIC Subpath Re-Optimization (K=22 beam + K=12 near-exact beam)
      int KB = min(N, 22);
      if (KB >= 13 && timer.elapsed() < 3.69) {
        int stepB = (N > 180) ? 7 : 3;
        for (int L = 0; L + KB <= N && timer.elapsed() < 3.69; L += stepB) popmusic_beam_dp(L, KB, 40);
        if (N > KB && timer.elapsed() < 3.69) popmusic_beam_dp(N - KB, KB, 40);
      }

      int K12 = min(N, 12);
      if (K12 >= 2 && timer.elapsed() < 3.73) {
        int step = (N > 180) ? 4 : 2;
        for (int pass = 0; pass < 2 && timer.elapsed() < 3.73; ++pass) {
          bool any_imp = false;
          for (int L = (pass % step); L + K12 <= N && timer.elapsed() < 3.73; L += step) {
            if (popmusic_beam_dp(L, K12, 0)) any_imp = true;
          }
          if (N > K12 && timer.elapsed() < 3.73 && popmusic_beam_dp(N - K12, K12, 0)) any_imp = true;
          if (!any_imp) break;
        }
      }

      pi = best_pi;
      rebuild_aux();
      best_reversal_pass(3.74);
      pi = best_pi;
      rebuild_aux();
      compound_dynasearch_loop(2, 3.78);
      local_polish(2, 3.80);
    }

    for (int k = 0; k < N; ++k) {
      if (k > 0) cout << ' ';
      cout << (best_pi[k] + 1);
    }
    cout << '\n';
  }
};

int main() {
  ios_base::sync_with_stdio(false);
  cin.tie(nullptr);
  SolverV13 solver;
  solver.solve();
  return 0;
}
