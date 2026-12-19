/**
 * Codeforces Contest 2291 - Problem A: Multi-Agent Collaboration Routing
 * Championship-Tier Solver (v4)
 *
 * Key Upgrades over v3:
 * - Local-move-calibrated SA temperature (prevents over-heating from full-range swap Cost outliers)
 * - Exact O(1)-per-step Best-Shift Sweep (evaluates ALL feasible j in [J_min(i), J_max(i)] for node i)
 * - Scatter Ruin & Best-Position Recreate LNS (removes K=6..12 low-efficiency/random nodes & reinserts globally)
 * - Contiguous Block Shift (L = 2, 3, 4) preserving longer high-S / low-R chains
 * - Budget-aware Top-16 Partner Lists + Guided Partner Shift
 * - Multi-pass Exact Bitmask DP (K <= 10) + Best-Shift Polish under strict 4.10s cutoff
 */

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <limits>
#include <numeric>
#include <vector>

using namespace std;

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
        int c = 0;
        if (!skip_ws(c)) return 0;
        long long res = 0;
        while (c >= '0' && c <= '9') {
            res = res * 10 + (c - '0');
            c = next_char();
        }
        return res;
    }

    static inline int read_int() {
        return static_cast<int>(read_ll());
    }

    static inline int32_t read_milli() {
        int c = 0;
        if (!skip_ws(c)) return 0;
        int32_t whole = 0;
        while (c >= '0' && c <= '9') {
            whole = whole * 10 + (c - '0');
            c = next_char();
        }
        int32_t frac = 0;
        int mult = 100;
        if (c == '.') {
            c = next_char();
            while (c >= '0' && c <= '9') {
                if (mult >= 1) {
                    frac += (c - '0') * mult;
                    mult /= 10;
                }
                c = next_char();
            }
        }
        return whole * 1000 + frac;
    }
}

struct Timer {
    chrono::steady_clock::time_point start_time;
    double limit_sec;

    explicit Timer(double sec = 4.08) : limit_sec(sec) {
        start_time = chrono::steady_clock::now();
    }

    inline double elapsed() const {
        return chrono::duration<double>(chrono::steady_clock::now() - start_time).count();
    }

    inline double remaining() const {
        return max(0.0, limit_sec - elapsed());
    }
};

struct XorShift64 {
    uint64_t state;
    explicit XorShift64(uint64_t seed = 202612170930ULL) : state(seed ? seed : 1ULL) {}

    inline uint64_t next() {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        return state;
    }

    inline int next_int(int l, int r) {
        if (l >= r) return l;
        return l + static_cast<int>(next() % static_cast<uint64_t>(r - l + 1));
    }

    inline double next_double() {
        return (next() >> 11) * (1.0 / 9007199254740992.0);
    }
};

class Solver2291AV4 {
private:
    Timer timer;
    XorShift64 rng;

    int N = 0, M = 0;
    long long L0 = 0, B = 0;

    vector<int32_t> Q_m;
    vector<long long> O, pin, pout;
    vector<int32_t> S_m, R_m;

    vector<vector<int>> adj, rev_adj;
    vector<uint8_t> has_edge;
    vector<int> orig_l, orig_r;
    vector<int> prop_l, prop_r;
    vector<int> topo_order;

    vector<uint64_t> desc_bits;
    vector<uint64_t> anc_bits;

    static constexpr int TOP_K = 16;
    vector<vector<int>> top_succ;
    vector<vector<int>> top_pred;

    int64_t Q_sum_m = 0;
    double U_val = 0.0;

    vector<int> pi;
    vector<int> pos;
    vector<int> min_succ_pos;
    vector<int> max_pred_pos;
    vector<__int128> P_O;
    vector<__int128> P_pin;

    __int128 cur_cost = 0;
    int64_t cur_G_m = 0;
    int64_t cur_E_m = 0;

    vector<int> best_pi;
    double best_points = -1.0;
    bool has_feasible = false;

    inline int32_t mat_S(int u, int v) const { return S_m[u * N + v]; }
    inline int32_t mat_R(int u, int v) const { return R_m[u * N + v]; }
    inline bool edge_uv(int u, int v) const { return has_edge[u * N + v] != 0; }

    inline double compute_points(int64_t G_m, int64_t E_m, __int128 cost) const {
        if (cost > B) return 0.0;
        double qg = static_cast<double>(Q_sum_m + G_m) * 0.001;
        double quality = (U_val > 0.0) ? (qg / U_val) : 1.0;
        double e_val = static_cast<double>(E_m) * 0.001;
        return 100.0 * quality * exp(-static_cast<double>(cost) / static_cast<double>(B)) * exp(-0.002 * e_val);
    }

    inline double compute_sa_obj(int64_t G_m, int64_t E_m, __int128 cost, double pen_lambda) const {
        double q_term = (U_val > 0.0) ? log(max(1e-18, static_cast<double>(Q_sum_m + G_m) * 0.001)) : 0.0;
        double c_ratio = static_cast<double>(cost) / static_cast<double>(B);
        double e_term = -0.002 * (static_cast<double>(E_m) * 0.001);
        double obj = q_term - c_ratio + e_term;
        if (cost > B) {
            double over = static_cast<double>(cost - B) / static_cast<double>(B);
            obj -= pen_lambda * (over + over * over * 10.0);
        }
        return obj;
    }

    void full_eval(const vector<int>& perm, __int128& out_cost, int64_t& out_G_m, int64_t& out_E_m) const {
        __int128 ctx = L0;
        __int128 cost = 0;
        int64_t G_m = 0, E_m = 0;
        int sz = static_cast<int>(perm.size());
        for (int k = 0; k < sz; ++k) {
            int u = perm[k];
            cost += static_cast<__int128>(pin[u]) * ctx + static_cast<__int128>(pout[u]) * O[u];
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
        for (int k = l_idx; k <= r_idx; ++k) {
            int u = pi[k];
            pos[u] = k;
            P_O[k + 1] = P_O[k] + O[u];
            P_pin[k + 1] = P_pin[k] + pin[u];
        }
    }

    inline void refresh_node_bounds(int u) {
        int mn = N;
        for (int v : adj[u]) mn = min(mn, pos[v]);
        min_succ_pos[u] = mn;
        int mx = -1;
        for (int p : rev_adj[u]) mx = max(mx, pos[p]);
        max_pred_pos[u] = mx;
    }

    inline void refresh_deg_bounds(int u) {
        refresh_node_bounds(u);
        for (int v : adj[u]) {
            if (pos[u] > max_pred_pos[v]) max_pred_pos[v] = pos[u];
            else refresh_node_bounds(v);
        }
        for (int p : rev_adj[u]) {
            if (pos[u] < min_succ_pos[p]) min_succ_pos[p] = pos[u];
            else refresh_node_bounds(p);
        }
    }

    void record_best() {
        if (cur_cost <= B) {
            double pts = compute_points(cur_G_m, cur_E_m, cur_cost);
            if (!has_feasible || pts > best_points + 1e-13) {
                has_feasible = true;
                best_points = pts;
                best_pi = pi;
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
        size_t head = 0;
        while (head < q.size()) {
            int u = q[head++];
            topo_order.push_back(u);
            for (int v : adj[u]) {
                if (--indeg[v] == 0) q.push_back(v);
            }
        }

        desc_bits.assign(N * 8, 0ULL);
        anc_bits.assign(N * 8, 0ULL);

        for (int idx = N - 1; idx >= 0; --idx) {
            int u = topo_order[idx];
            uint64_t* du = &desc_bits[u * 8];
            for (int v : adj[u]) {
                du[v >> 6] |= (1ULL << (v & 63));
                const uint64_t* dv = &desc_bits[v * 8];
                for (int w = 0; w < 8; ++w) du[w] |= dv[w];
            }
        }
        for (int u : topo_order) {
            uint64_t* au = &anc_bits[u * 8];
            for (int p : rev_adj[u]) {
                au[p >> 6] |= (1ULL << (p & 63));
                const uint64_t* ap = &anc_bits[p * 8];
                for (int w = 0; w < 8; ++w) au[w] |= ap[w];
            }
        }

        for (int u : topo_order) {
            int acnt = 0;
            const uint64_t* au = &anc_bits[u * 8];
            for (int w = 0; w < 8; ++w) acnt += __builtin_popcountll(au[w]);
            prop_l[u] = max(prop_l[u], acnt);
            for (int v : adj[u]) prop_l[v] = max(prop_l[v], prop_l[u] + 1);
        }
        for (int idx = N - 1; idx >= 0; --idx) {
            int u = topo_order[idx];
            int dcnt = 0;
            const uint64_t* du = &desc_bits[u * 8];
            for (int w = 0; w < 8; ++w) dcnt += __builtin_popcountll(du[w]);
            prop_r[u] = min(prop_r[u], N - 1 - dcnt);
            for (int v : adj[u]) prop_r[u] = min(prop_r[u], prop_r[v] - 1);
        }
    }

    void build_top_partners() {
        top_succ.assign(N, {});
        top_pred.assign(N, {});
        if (N <= 1) return;
        double est_qg = static_cast<double>(Q_sum_m) * 0.001 + 50.0 * (N - 1);
        double wG = (U_val > 0.0) ? (0.001 / max(1.0, est_qg)) : 0.0;
        double wE = 0.002 * 0.001;
        double wC = 0.25 / static_cast<double>(B);

        vector<pair<double, int>> buf;
        buf.reserve(N);
        for (int u = 0; u < N; ++u) {
            buf.clear();
            for (int v = 0; v < N; ++v) {
                if (u == v || edge_uv(v, u)) continue;
                double dC = static_cast<double>(pin[v]) * O[u] - static_cast<double>(pin[u]) * O[v];
                double sc = wG * mat_S(u, v) - wE * mat_R(u, v) - wC * dC;
                buf.push_back({sc, v});
            }
            int k = min(TOP_K, static_cast<int>(buf.size()));
            if (k > 0) {
                partial_sort(buf.begin(), buf.begin() + k, buf.end(),
                             [](const auto& a, const auto& b) { return a.first > b.first; });
                for (int i = 0; i < k; ++i) top_succ[u].push_back(buf[i].second);
            }

            buf.clear();
            for (int p = 0; p < N; ++p) {
                if (p == u || edge_uv(u, p)) continue;
                double dC = static_cast<double>(pin[u]) * O[p] - static_cast<double>(pin[p]) * O[u];
                double sc = wG * mat_S(p, u) - wE * mat_R(p, u) - wC * dC;
                buf.push_back({sc, p});
            }
            k = min(TOP_K, static_cast<int>(buf.size()));
            if (k > 0) {
                partial_sort(buf.begin(), buf.begin() + k, buf.end(),
                             [](const auto& a, const auto& b) { return a.first > b.first; });
                for (int i = 0; i < k; ++i) top_pred[u].push_back(buf[i].second);
            }
        }
    }

    bool build_initial(double w_wspt, double w_collab, double w_risk, double w_edf, double noise, vector<int>& out_perm) {
        out_perm.clear();
        out_perm.reserve(N);
        vector<int> indeg(N, 0);
        for (int u = 0; u < N; ++u) {
            for (int v : adj[u]) indeg[v]++;
        }

        vector<int> ready;
        ready.reserve(N);
        for (int u = 0; u < N; ++u) {
            if (indeg[u] == 0) ready.push_back(u);
        }

        vector<uint8_t> used(N, 0);
        int prev_u = -1;

        for (int k = 0; k < N; ++k) {
            for (int u = 0; u < N; ++u) {
                if (!used[u] && prop_r[u] < k) return false;
            }

            int urgent_u = -1, urgent_cnt = 0;
            for (int u : ready) {
                if (prop_l[u] <= k && prop_r[u] == k) {
                    urgent_u = u;
                    urgent_cnt++;
                }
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
                    double sc = w_wspt * wspt + w_collab * g_val - w_risk * r_val + w_edf * edf_b + noise * rng.next_double();
                    if (sc > best_sc) {
                        best_sc = sc;
                        best_u = u;
                    }
                }
            }

            if (best_u == -1) return false;
            out_perm.push_back(best_u);
            used[best_u] = 1;
            prev_u = best_u;

            for (size_t i = 0; i < ready.size(); ++i) {
                if (ready[i] == best_u) {
                    ready[i] = ready.back();
                    ready.pop_back();
                    break;
                }
            }
            for (int v : adj[best_u]) {
                if (--indeg[v] == 0) ready.push_back(v);
            }
        }
        return static_cast<int>(out_perm.size()) == N;
    }

    inline bool can_adj_swap(int k) const {
        int u = pi[k], v = pi[k + 1];
        return (k + 1 <= prop_r[u]) && (k >= prop_l[v]) && !edge_uv(u, v);
    }

    inline void adj_swap_delta(int k, int64_t& dG_m, int64_t& dE_m, __int128& dCost) const {
        int u = pi[k], v = pi[k + 1];
        dCost = static_cast<__int128>(pin[u]) * O[v] - static_cast<__int128>(pin[v]) * O[u];
        dG_m = static_cast<int64_t>(mat_S(v, u)) - mat_S(u, v);
        dE_m = static_cast<int64_t>(mat_R(v, u)) - mat_R(u, v);
        if (k > 0) {
            int p = pi[k - 1];
            dG_m += static_cast<int64_t>(mat_S(p, v)) - mat_S(p, u);
            dE_m += static_cast<int64_t>(mat_R(p, v)) - mat_R(p, u);
        }
        if (k + 2 < N) {
            int nx = pi[k + 2];
            dG_m += static_cast<int64_t>(mat_S(u, nx)) - mat_S(v, nx);
            dE_m += static_cast<int64_t>(mat_R(u, nx)) - mat_R(v, nx);
        }
    }

    inline void apply_adj_swap(int k, int64_t dG_m, int64_t dE_m, __int128 dCost) {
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
        if (j < prop_l[u] || j > prop_r[u]) return false;
        if (i < prop_l[v] || i > prop_r[v]) return false;
        return (j < min_succ_pos[u]) && (i > max_pred_pos[v]);
    }

    inline void swap_delta(int i, int j, int64_t& dG_m, int64_t& dE_m, __int128& dCost) const {
        if (j == i + 1) {
            adj_swap_delta(i, dG_m, dE_m, dCost);
            return;
        }
        int u = pi[i], v = pi[j];
        __int128 sumO = P_O[j] - P_O[i + 1];
        __int128 sumPin = P_pin[j] - P_pin[i + 1];
        dCost = static_cast<__int128>(O[v] - O[u]) * sumPin
              + static_cast<__int128>(pin[u] - pin[v]) * sumO
              + static_cast<__int128>(pin[u]) * O[v]
              - static_cast<__int128>(pin[v]) * O[u];

        dG_m = 0;
        dE_m = 0;
        if (i > 0) {
            dG_m += static_cast<int64_t>(mat_S(pi[i - 1], v)) - mat_S(pi[i - 1], u);
            dE_m += static_cast<int64_t>(mat_R(pi[i - 1], v)) - mat_R(pi[i - 1], u);
        }
        dG_m += static_cast<int64_t>(mat_S(v, pi[i + 1])) - mat_S(u, pi[i + 1]);
        dE_m += static_cast<int64_t>(mat_R(v, pi[i + 1])) - mat_R(u, pi[i + 1]);

        dG_m += static_cast<int64_t>(mat_S(pi[j - 1], u)) - mat_S(pi[j - 1], v);
        dE_m += static_cast<int64_t>(mat_R(pi[j - 1], u)) - mat_R(pi[j - 1], v);
        if (j + 1 < N) {
            dG_m += static_cast<int64_t>(mat_S(u, pi[j + 1])) - mat_S(v, pi[j + 1]);
            dE_m += static_cast<int64_t>(mat_R(u, pi[j + 1])) - mat_R(v, pi[j + 1]);
        }
    }

    inline void apply_swap(int i, int j, int64_t dG_m, int64_t dE_m, __int128 dCost) {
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
            for (int k = i + 1; k <= j; ++k) {
                if (k - 1 < prop_l[pi[k]]) return false;
            }
        } else {
            if (j <= max_pred_pos[u]) return false;
            for (int k = j; k < i; ++k) {
                if (k + 1 > prop_r[pi[k]]) return false;
            }
        }
        return true;
    }

    inline void shift_delta(int i, int j, int64_t& dG_m, int64_t& dE_m, __int128& dCost) const {
        int u = pi[i];
        dG_m = 0;
        dE_m = 0;
        if (j > i) {
            __int128 sumO = P_O[j + 1] - P_O[i + 1];
            __int128 sumPin = P_pin[j + 1] - P_pin[i + 1];
            dCost = static_cast<__int128>(pin[u]) * sumO - static_cast<__int128>(O[u]) * sumPin;

            if (i > 0) {
                dG_m -= mat_S(pi[i - 1], u);
                dE_m -= mat_R(pi[i - 1], u);
            }
            dG_m -= mat_S(u, pi[i + 1]);
            dE_m -= mat_R(u, pi[i + 1]);
            if (i > 0) {
                dG_m += mat_S(pi[i - 1], pi[i + 1]);
                dE_m += mat_R(pi[i - 1], pi[i + 1]);
            }
            dG_m += mat_S(pi[j], u);
            dE_m += mat_R(pi[j], u);
            if (j + 1 < N) {
                dG_m -= mat_S(pi[j], pi[j + 1]);
                dE_m -= mat_R(pi[j], pi[j + 1]);
                dG_m += mat_S(u, pi[j + 1]);
                dE_m += mat_R(u, pi[j + 1]);
            }
        } else {
            __int128 sumO = P_O[i] - P_O[j];
            __int128 sumPin = P_pin[i] - P_pin[j];
            dCost = static_cast<__int128>(O[u]) * sumPin - static_cast<__int128>(pin[u]) * sumO;

            dG_m -= mat_S(pi[i - 1], u);
            dE_m -= mat_R(pi[i - 1], u);
            if (i + 1 < N) {
                dG_m -= mat_S(u, pi[i + 1]);
                dE_m -= mat_R(u, pi[i + 1]);
                dG_m += mat_S(pi[i - 1], pi[i + 1]);
                dE_m += mat_R(pi[i - 1], pi[i + 1]);
            }
            if (j > 0) {
                dG_m -= mat_S(pi[j - 1], pi[j]);
                dE_m -= mat_R(pi[j - 1], pi[j]);
                dG_m += mat_S(pi[j - 1], u);
                dE_m += mat_R(pi[j - 1], u);
            }
            dG_m += mat_S(u, pi[j]);
            dE_m += mat_R(u, pi[j]);
        }
    }

    inline void apply_shift(int i, int j, int64_t dG_m, int64_t dE_m, __int128 dCost) {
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
            int u = pi[i + t];
            int np = j + t;
            if (np < prop_l[u] || np > prop_r[u]) return false;
        }
        if (j > i) {
            int end_k = j + L - 1;
            for (int k = i + L; k <= end_k; ++k) {
                int w = pi[k];
                if (k - L < prop_l[w]) return false;
                for (int t = 0; t < L; ++t) {
                    if (edge_uv(pi[i + t], w)) return false;
                }
            }
        } else {
            for (int k = j; k < i; ++k) {
                int w = pi[k];
                if (k + L > prop_r[w]) return false;
                for (int t = 0; t < L; ++t) {
                    if (edge_uv(w, pi[i + t])) return false;
                }
            }
        }
        return true;
    }

    inline void block_shift_delta(int i, int L, int j, int64_t& dG_m, int64_t& dE_m, __int128& dCost) const {
        __int128 blkO = P_O[i + L] - P_O[i];
        __int128 blkPin = P_pin[i + L] - P_pin[i];
        int first_u = pi[i];
        int last_u = pi[i + L - 1];
        dG_m = 0;
        dE_m = 0;

        if (j > i) {
            int end_k = j + L - 1;
            __int128 midO = P_O[end_k + 1] - P_O[i + L];
            __int128 midPin = P_pin[end_k + 1] - P_pin[i + L];
            dCost = blkPin * midO - blkO * midPin;

            if (i > 0) {
                dG_m -= mat_S(pi[i - 1], first_u);
                dE_m -= mat_R(pi[i - 1], first_u);
            }
            dG_m -= mat_S(last_u, pi[i + L]);
            dE_m -= mat_R(last_u, pi[i + L]);
            if (i > 0) {
                dG_m += mat_S(pi[i - 1], pi[i + L]);
                dE_m += mat_R(pi[i - 1], pi[i + L]);
            }
            dG_m += mat_S(pi[end_k], first_u);
            dE_m += mat_R(pi[end_k], first_u);
            if (end_k + 1 < N) {
                dG_m -= mat_S(pi[end_k], pi[end_k + 1]);
                dE_m -= mat_R(pi[end_k], pi[end_k + 1]);
                dG_m += mat_S(last_u, pi[end_k + 1]);
                dE_m += mat_R(last_u, pi[end_k + 1]);
            }
        } else {
            __int128 midO = P_O[i] - P_O[j];
            __int128 midPin = P_pin[i] - P_pin[j];
            dCost = blkO * midPin - blkPin * midO;

            dG_m -= mat_S(pi[i - 1], first_u);
            dE_m -= mat_R(pi[i - 1], first_u);
            if (i + L < N) {
                dG_m -= mat_S(last_u, pi[i + L]);
                dE_m -= mat_R(last_u, pi[i + L]);
                dG_m += mat_S(pi[i - 1], pi[i + L]);
                dE_m += mat_R(pi[i - 1], pi[i + L]);
            }
            if (j > 0) {
                dG_m -= mat_S(pi[j - 1], pi[j]);
                dE_m -= mat_R(pi[j - 1], pi[j]);
                dG_m += mat_S(pi[j - 1], first_u);
                dE_m += mat_R(pi[j - 1], first_u);
            }
            dG_m += mat_S(last_u, pi[j]);
            dE_m += mat_R(last_u, pi[j]);
        }
    }

    void apply_block_shift(int i, int L, int j, int64_t dG_m, int64_t dE_m, __int128 dCost) {
        int buf[4];
        for (int t = 0; t < L; ++t) buf[t] = pi[i + t];
        int lo = min(i, j), hi = max(i + L - 1, j + L - 1);
        if (j > i) {
            int shift_cnt = j - i;
            for (int k = 0; k < shift_cnt; ++k) pi[i + k] = pi[i + L + k];
        } else {
            int shift_cnt = i - j;
            for (int k = shift_cnt - 1; k >= 0; --k) pi[j + L + k] = pi[j + k];
        }
        for (int t = 0; t < L; ++t) pi[j + t] = buf[t];
        update_prefix_range(lo, hi);
        cur_G_m += dG_m;
        cur_E_m += dE_m;
        cur_cost += dCost;
        for (int k = lo; k <= hi; ++k) refresh_deg_bounds(pi[k]);
    }

    bool try_2opt(int i, int j, double T, double pen_lambda, double& cur_obj) {
        if (j - i < 2) return false;
        for (int a = i; a <= j; ++a) {
            int u = pi[a];
            int np = i + (j - a);
            if (np < prop_l[u] || np > prop_r[u]) return false;
        }
        for (int a = i; a < j; ++a) {
            for (int b = a + 1; b <= j; ++b) {
                if (edge_uv(pi[a], pi[b])) return false;
            }
        }
        int64_t dG_m = 0, dE_m = 0;
        if (i > 0) {
            dG_m += static_cast<int64_t>(mat_S(pi[i - 1], pi[j])) - mat_S(pi[i - 1], pi[i]);
            dE_m += static_cast<int64_t>(mat_R(pi[i - 1], pi[j])) - mat_R(pi[i - 1], pi[i]);
        }
        if (j + 1 < N) {
            dG_m += static_cast<int64_t>(mat_S(pi[i], pi[j + 1])) - mat_S(pi[j], pi[j + 1]);
            dE_m += static_cast<int64_t>(mat_R(pi[i], pi[j + 1])) - mat_R(pi[j], pi[j + 1]);
        }
        for (int k = i; k < j; ++k) {
            dG_m += static_cast<int64_t>(mat_S(pi[k + 1], pi[k])) - mat_S(pi[k], pi[k + 1]);
            dE_m += static_cast<int64_t>(mat_R(pi[k + 1], pi[k])) - mat_R(pi[k], pi[k + 1]);
        }

        __int128 old_seg_cost = 0, new_seg_cost = 0;
        __int128 ctx_old = L0 + P_O[i], ctx_new = ctx_old;
        for (int k = i; k <= j; ++k) {
            int u = pi[k];
            old_seg_cost += static_cast<__int128>(pin[u]) * ctx_old;
            ctx_old += O[u];
            int v = pi[j - (k - i)];
            new_seg_cost += static_cast<__int128>(pin[v]) * ctx_new;
            ctx_new += O[v];
        }
        __int128 dCost = new_seg_cost - old_seg_cost;
        double new_obj = compute_sa_obj(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost, pen_lambda);
        double delta = new_obj - cur_obj;
        if (delta >= 0.0 || rng.next_double() < exp(delta / T)) {
            reverse(pi.begin() + i, pi.begin() + j + 1);
            update_prefix_range(i, j);
            cur_G_m += dG_m;
            cur_E_m += dE_m;
            cur_cost += dCost;
            for (int k = i; k <= j; ++k) refresh_deg_bounds(pi[k]);
            cur_obj = new_obj;
            record_best();
            return true;
        }
        return false;
    }

    // Exact O(1)-per-step sweep of ALL valid shift targets j for node at position i
    bool best_shift_for_pos(int i) {
        int u = pi[i];
        int max_r = min(prop_r[u], min_succ_pos[u] - 1);
        int min_l = max(prop_l[u], max_pred_pos[u] + 1);

        double best_pts = compute_points(cur_G_m, cur_E_m, cur_cost);
        int best_j = -1;
        int64_t best_dG = 0, best_dE = 0;
        __int128 best_dC = 0;

        // Sweep right
        for (int j = i + 1; j <= max_r; ++j) {
            if (j - 1 < prop_l[pi[j]]) break;
            int64_t dG_m, dE_m;
            __int128 dCost;
            shift_delta(i, j, dG_m, dE_m, dCost);
            if (cur_cost + dCost <= B) {
                double pts = compute_points(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost);
                if (pts > best_pts + 1e-13) {
                    best_pts = pts;
                    best_j = j;
                    best_dG = dG_m;
                    best_dE = dE_m;
                    best_dC = dCost;
                }
            }
        }
        // Sweep left
        for (int j = i - 1; j >= min_l; --j) {
            if (j + 1 > prop_r[pi[j]]) break;
            int64_t dG_m, dE_m;
            __int128 dCost;
            shift_delta(i, j, dG_m, dE_m, dCost);
            if (cur_cost + dCost <= B) {
                double pts = compute_points(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost);
                if (pts > best_pts + 1e-13) {
                    best_pts = pts;
                    best_j = j;
                    best_dG = dG_m;
                    best_dE = dE_m;
                    best_dC = dCost;
                }
            }
        }
        if (best_j != -1) {
            apply_shift(i, best_j, best_dG, best_dE, best_dC);
            record_best();
            return true;
        }
        return false;
    }

    void best_shift_polish(int max_passes = 2) {
        for (int pass = 0; pass < max_passes && timer.remaining() > 0.08; ++pass) {
            bool imp = false;
            for (int i = 0; i < N && timer.remaining() > 0.06; ++i) {
                if (best_shift_for_pos(i)) imp = true;
            }
            if (!imp) break;
        }
    }

    // Scatter Ruin & Global Best-Position Recreate
    void scatter_lns(int K_rem) {
        if (N < 10 || K_rem < 2) return;
        K_rem = min(K_rem, N / 3);
        vector<uint8_t> removed(N, 0);
        vector<int> rem_nodes;
        rem_nodes.reserve(K_rem);

        // Pick K_rem nodes (mix of low-gain and random)
        while (static_cast<int>(rem_nodes.size()) < K_rem) {
            int idx = rng.next_int(0, N - 1);
            int u = pi[idx];
            if (!removed[u]) {
                removed[u] = 1;
                rem_nodes.push_back(u);
            }
        }

        // Order rem_nodes topologically so prerequisites are inserted first
        vector<int> rem_ordered;
        rem_ordered.reserve(K_rem);
        for (int u : topo_order) {
            if (removed[u]) rem_ordered.push_back(u);
        }

        vector<int> base;
        base.reserve(N);
        for (int u : pi) {
            if (!removed[u]) base.push_back(u);
        }

        double wG = (U_val > 0.0) ? (0.001 / max(1e-6, static_cast<double>(Q_sum_m + cur_G_m) * 0.001)) : 0.0;
        double wE = 0.002 * 0.001;
        double wC = 1.0 / static_cast<double>(B);

        // Reinsert each removed node at its best DAG+interval+cost feasible slot
        for (int u : rem_ordered) {
            int sz = static_cast<int>(base.size());
            int min_p = 0, max_p = sz;
            for (int k = 0; k < sz; ++k) {
                int w = base[k];
                if (edge_uv(w, u)) min_p = max(min_p, k + 1);
                if (edge_uv(u, w)) max_p = min(max_p, k);
            }
            min_p = max(min_p, prop_l[u]);
            max_p = min(max_p, prop_r[u]);

            // Also check shifted elements' prop_l / prop_r!
            int best_p = -1;
            double best_sc = -1e30;

            vector<__int128> prefO(sz + 1, 0), prefPin(sz + 1, 0);
            for (int k = 0; k < sz; ++k) {
                prefO[k + 1] = prefO[k] + O[base[k]];
                prefPin[k + 1] = prefPin[k] + pin[base[k]];
            }

            // Valid suffix bound: all k >= p must satisfy k+1 <= prop_r[base[k]]
            int earliest_p = sz;
            while (earliest_p > min_p && earliest_p <= prop_r[base[earliest_p - 1]]) {
                earliest_p--;
            }
            // Wait: if we insert at p, base[k] for k>=p shifts to k+1, so k+1 <= prop_r[base[k]]
            // Thus p cannot be smaller than earliest_p!
            int low_p = max(min_p, earliest_p);
            for (int p = low_p; p <= max_p; ++p) {
                // Check prefix: for k < p, base[k] stays at k, which is already valid;
                // Wait: what if earlier insertions shifted base[k]? Check k >= orig_l/prop_l?
                // Actually, in base, k is <= original pos, so we check prop_l[base[k]] <= k:
                bool ok = true;
                if (p > 0 && prop_l[base[p - 1]] > p - 1) ok = false;
                if (!ok) continue;

                double dG = 0.0, dE = 0.0;
                if (p > 0) {
                    dG += mat_S(base[p - 1], u);
                    dE += mat_R(base[p - 1], u);
                }
                if (p < sz) {
                    dG += mat_S(u, base[p]);
                    dE += mat_R(u, base[p]);
                }
                if (p > 0 && p < sz) {
                    dG -= mat_S(base[p - 1], base[p]);
                    dE -= mat_R(base[p - 1], base[p]);
                }
                __int128 ctx = L0 + prefO[p];
                __int128 dC = static_cast<__int128>(pin[u]) * ctx + static_cast<__int128>(pout[u]) * O[u]
                            + static_cast<__int128>(O[u]) * (prefPin[sz] - prefPin[p]);
                double sc = wG * dG - wE * dE - wC * static_cast<double>(dC);
                if (sc > best_sc) {
                    best_sc = sc;
                    best_p = p;
                }
            }
            if (best_p == -1) return; // abort if tight interval blocked
            base.insert(base.begin() + best_p, u);
        }

        // Verify intervals & cost
        for (int k = 0; k < N; ++k) {
            if (k < prop_l[base[k]] || k > prop_r[base[k]]) return;
        }
        __int128 nc = 0;
        int64_t ng = 0, ne = 0;
        full_eval(base, nc, ng, ne);
        if (nc <= B) {
            double old_pts = compute_points(cur_G_m, cur_E_m, cur_cost);
            double new_pts = compute_points(ng, ne, nc);
            if (new_pts > old_pts + 1e-13) {
                pi = std::move(base);
                rebuild_aux();
                record_best();
            }
        }
    }

    void repair_budget(double max_sec) {
        double deadline = timer.elapsed() + max_sec;
        while (cur_cost > B && timer.elapsed() < deadline) {
            bool moved = false;
            for (int k = 0; k + 1 < N; ++k) {
                if (!can_adj_swap(k)) continue;
                int64_t dG_m, dE_m;
                __int128 dCost;
                adj_swap_delta(k, dG_m, dE_m, dCost);
                if (dCost < 0) {
                    apply_adj_swap(k, dG_m, dE_m, dCost);
                    moved = true;
                    if (cur_cost <= B) return;
                }
            }
            if (!moved && N >= 2) {
                int i = rng.next_int(0, N - 1);
                int j = rng.next_int(0, N - 1);
                if (can_shift(i, j)) {
                    int64_t dG_m, dE_m;
                    __int128 dCost;
                    shift_delta(i, j, dG_m, dE_m, dCost);
                    if (dCost <= 0 || rng.next_double() < 0.05) {
                        apply_shift(i, j, dG_m, dE_m, dCost);
                    }
                }
            }
        }
    }

    bool exact_window_dp(int L, int K) {
        if (K < 2 || K > 10 || L < 0 || L + K > N) return false;
        int sub[10];
        for (int i = 0; i < K; ++i) sub[i] = pi[L + i];

        int prereq[10] = {0};
        for (int a = 0; a < K; ++a) {
            for (int b = 0; b < K; ++b) {
                if (a != b && edge_uv(sub[a], sub[b])) prereq[b] |= (1 << a);
            }
        }

        __int128 T_L = L0 + P_O[L];
        const int FULL = (1 << K) - 1;
        static __int128 O_mask[1024];
        O_mask[0] = 0;
        for (int m = 1; m <= FULL; ++m) {
            int lsb = m & -m;
            int idx = __builtin_ctz(lsb);
            O_mask[m] = O_mask[m ^ lsb] + O[sub[idx]];
        }

        double wG = (U_val > 0.0) ? (0.001 / max(1e-6, static_cast<double>(Q_sum_m + cur_G_m) * 0.001)) : 0.0;
        double wE = 0.002 * 0.001;
        double wC = 1.0 / static_cast<double>(B);

        static double dp[1024][10];
        static int8_t par[1024][10];
        for (int m = 0; m <= FULL; ++m) {
            for (int last = 0; last < K; ++last) {
                dp[m][last] = -1e30;
                par[m][last] = -1;
            }
        }

        int prev_out = (L > 0) ? pi[L - 1] : -1;
        int next_out = (L + K < N) ? pi[L + K] : -1;

        for (int a = 0; a < K; ++a) {
            if (prereq[a] != 0) continue;
            int u = sub[a];
            if (L < prop_l[u] || L > prop_r[u]) continue;
            __int128 c = static_cast<__int128>(pin[u]) * T_L + static_cast<__int128>(pout[u]) * O[u];
            double g = (prev_out >= 0) ? static_cast<double>(mat_S(prev_out, u)) : 0.0;
            double e = (prev_out >= 0) ? static_cast<double>(mat_R(prev_out, u)) : 0.0;
            dp[1 << a][a] = wG * g - wE * e - wC * static_cast<double>(c);
        }

        for (int m = 1; m < FULL; ++m) {
            int step = __builtin_popcount(static_cast<unsigned>(m));
            int pos_k = L + step;
            __int128 ctx = T_L + O_mask[m];
            for (int last = 0; last < K; ++last) {
                if (!(m & (1 << last))) continue;
                double cur_v = dp[m][last];
                if (cur_v < -1e25) continue;
                int u_last = sub[last];
                for (int nxt = 0; nxt < K; ++nxt) {
                    if (m & (1 << nxt)) continue;
                    if ((m & prereq[nxt]) != prereq[nxt]) continue;
                    int u_nxt = sub[nxt];
                    if (pos_k < prop_l[u_nxt] || pos_k > prop_r[u_nxt]) continue;
                    __int128 c = static_cast<__int128>(pin[u_nxt]) * ctx + static_cast<__int128>(pout[u_nxt]) * O[u_nxt];
                    double g = static_cast<double>(mat_S(u_last, u_nxt));
                    double e = static_cast<double>(mat_R(u_last, u_nxt));
                    int nm = m | (1 << nxt);
                    if (nm == FULL && next_out >= 0) {
                        g += static_cast<double>(mat_S(u_nxt, next_out));
                        e += static_cast<double>(mat_R(u_nxt, next_out));
                    }
                    double val = cur_v + wG * g - wE * e - wC * static_cast<double>(c);
                    if (val > dp[nm][nxt]) {
                        dp[nm][nxt] = val;
                        par[nm][nxt] = static_cast<int8_t>(last);
                    }
                }
            }
        }

        int best_last = -1;
        double best_val = -1e30;
        for (int last = 0; last < K; ++last) {
            if (dp[FULL][last] > best_val) {
                best_val = dp[FULL][last];
                best_last = last;
            }
        }
        if (best_last == -1) return false;

        int order_idx[10];
        int m = FULL, cur = best_last;
        for (int s = K - 1; s >= 0; --s) {
            order_idx[s] = sub[cur];
            int p = par[m][cur];
            m ^= (1 << cur);
            cur = p;
        }

        bool same = true;
        for (int s = 0; s < K; ++s) {
            if (pi[L + s] != order_idx[s]) { same = false; break; }
        }
        if (same) return false;

        vector<int> saved = pi;
        double old_pts = compute_points(cur_G_m, cur_E_m, cur_cost);
        for (int s = 0; s < K; ++s) pi[L + s] = order_idx[s];
        rebuild_aux();
        double new_pts = compute_points(cur_G_m, cur_E_m, cur_cost);
        if (cur_cost <= B && new_pts > old_pts + 1e-13) {
            record_best();
            return true;
        }
        pi = std::move(saved);
        rebuild_aux();
        return false;
    }

    void local_polish(int max_passes = 4) {
        for (int pass = 0; pass < max_passes && timer.remaining() > 0.05; ++pass) {
            bool improved = false;
            for (int k = 0; k + 1 < N; ++k) {
                if (!can_adj_swap(k)) continue;
                int64_t dG_m, dE_m;
                __int128 dCost;
                adj_swap_delta(k, dG_m, dE_m, dCost);
                if (cur_cost + dCost > B) continue;
                double new_pts = compute_points(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost);
                double old_pts = compute_points(cur_G_m, cur_E_m, cur_cost);
                if (new_pts > old_pts + 1e-13) {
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
            for (int b = 0; b < len; ++b) {
                if (a != b && edge_uv(sub[a], sub[b])) indeg[b]++;
            }
        }
        vector<uint8_t> used(len, 0);
        vector<int> rebuilt;
        rebuilt.reserve(len);
        int prev_u = (L > 0) ? pi[L - 1] : -1;
        int next_u = (R_idx + 1 < N) ? pi[R_idx + 1] : -1;

        double wG = (U_val > 0.0) ? (0.001 / max(1e-6, static_cast<double>(Q_sum_m + cur_G_m) * 0.001)) : 0.0;
        double wE = 0.002 * 0.001;
        double wC = 1.0 / static_cast<double>(B);
        __int128 ctx = L0 + P_O[L];

        for (int step = 0; step < len; ++step) {
            int pos_k = L + step;
            int best_idx = -1;
            double best_sc = -1e30;
            bool urgent = false;
            for (int a = 0; a < len; ++a) {
                if (!used[a] && indeg[a] == 0 && pos_k >= prop_l[sub[a]] && pos_k <= prop_r[sub[a]] && prop_r[sub[a]] == pos_k) {
                    best_idx = a;
                    urgent = true;
                    break;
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
                    __int128 c = static_cast<__int128>(pin[u]) * ctx + static_cast<__int128>(pout[u]) * O[u];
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
            for (int b = 0; b < len; ++b) {
                if (!used[b] && edge_uv(chosen, sub[b])) indeg[b]--;
            }
        }

        vector<int> saved = pi;
        for (int s = 0; s < len; ++s) pi[L + s] = rebuilt[s];
        rebuild_aux();
        if (cur_cost > B) {
            pi = std::move(saved);
            rebuild_aux();
        } else {
            record_best();
        }
    }

    // Calibrate temperature from LOCAL moves (adj swaps & local shifts <= 20)
    double calibrate_local_temp(double pen_lambda) {
        vector<double> deltas;
        deltas.reserve(160);
        double base_obj = compute_sa_obj(cur_G_m, cur_E_m, cur_cost, pen_lambda);
        for (int t = 0; t < 160; ++t) {
            if (t & 1) {
                int k = rng.next_int(0, N - 2);
                if (can_adj_swap(k)) {
                    int64_t dG_m, dE_m;
                    __int128 dCost;
                    adj_swap_delta(k, dG_m, dE_m, dCost);
                    double nobj = compute_sa_obj(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost, pen_lambda);
                    double d = abs(nobj - base_obj);
                    if (d > 1e-12) deltas.push_back(d);
                }
            } else {
                int i = rng.next_int(0, N - 1);
                int lo = max(prop_l[pi[i]], i - 20);
                int hi = min(prop_r[pi[i]], i + 20);
                if (lo < hi) {
                    int j = rng.next_int(lo, hi);
                    if (can_shift(i, j)) {
                        int64_t dG_m, dE_m;
                        __int128 dCost;
                        shift_delta(i, j, dG_m, dE_m, dCost);
                        double nobj = compute_sa_obj(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost, pen_lambda);
                        double d = abs(nobj - base_obj);
                        if (d > 1e-12) deltas.push_back(d);
                    }
                }
            }
        }
        if (deltas.empty()) return 0.005;
        nth_element(deltas.begin(), deltas.begin() + deltas.size() / 2, deltas.end());
        double med = deltas[deltas.size() / 2];
        return clamp(med * 2.5, 2e-4, 0.025);
    }

public:
    Solver2291AV4() : timer(4.08), rng(202612170930ULL) {}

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
        U_val = static_cast<double>(Q_sum_m) * 0.001 + 100.0 * (N - 1);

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
    }

    void solve() {
        read_input();
        if (N <= 0) return;
        if (N == 1) {
            cout << "1\n";
            return;
        }

        propagate_constraints();
        build_top_partners();

        // Phase 1: Multi-start tournament + best-shift polish on top starts (0.40s)
        struct Config { double wspt, col, risk, edf, noise; };
        Config cfgs[] = {
            {10.0, 0.0, 0.0, 1.0, 0.0},
            {1.0, 1.0, 0.2, 2.0, 0.0},
            {0.0, 2.0, 1.0, 1.5, 0.0},
            {0.0, 0.0, 0.0, 10.0, 0.01},
            {5.0, 1.5, 0.5, 1.5, 0.5},
            {2.0, 2.5, 1.5, 1.0, 1.0},
        };
        vector<int> cand;
        for (int s = 0; s < 32 && timer.elapsed() < 0.35; ++s) {
            const auto& cfg = cfgs[s % 6];
            if (build_initial(cfg.wspt, cfg.col, cfg.risk, cfg.edf, cfg.noise + (s >= 6 ? 1.5 : 0.0), cand)) {
                pi = std::move(cand);
                rebuild_aux();
                if (cur_cost > B) repair_budget(0.06);
                if (cur_cost <= B) {
                    local_polish(2);
                    if (s < 6 && timer.elapsed() < 0.35) best_shift_polish(1);
                }
            }
        }

        if (!has_feasible) {
            pi = topo_order;
            rebuild_aux();
            repair_budget(0.4);
            record_best();
            if (!has_feasible) {
                best_pi = pi;
                has_feasible = true;
            }
        }

        // Phase 2: Local-Calibrated SA + Guided Partner Shifts + 2-opt + Block Shifts + Scatter LNS (0.35s -> 3.65s)
        pi = best_pi;
        rebuild_aux();

        double pen_lambda = 10.0;
        double T_start = calibrate_local_temp(pen_lambda);
        double T_end = 1e-6;
        double T = T_start;
        double cur_obj = compute_sa_obj(cur_G_m, cur_E_m, cur_cost, pen_lambda);
        uint64_t iter = 0, last_lns = 0;
        int span_shift = max(45, N / 2);

        while (true) {
            if ((iter & 511ULL) == 0) {
                double el = timer.elapsed();
                if (el >= 3.65) break;
                double progress = min(1.0, max(0.0, (el - 0.35) / 3.30));
                T = T_start * pow(T_end / T_start, progress);
                pen_lambda = 10.0 + 990.0 * progress * progress;
                cur_obj = compute_sa_obj(cur_G_m, cur_E_m, cur_cost, pen_lambda);
            }
            iter++;

            double mv = rng.next_double();
            if (mv < 0.24) {
                int k = rng.next_int(0, N - 2);
                if (can_adj_swap(k)) {
                    int64_t dG_m, dE_m;
                    __int128 dCost;
                    adj_swap_delta(k, dG_m, dE_m, dCost);
                    double new_obj = compute_sa_obj(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost, pen_lambda);
                    double delta = new_obj - cur_obj;
                    if (delta >= 0.0 || rng.next_double() < exp(delta / T)) {
                        apply_adj_swap(k, dG_m, dE_m, dCost);
                        cur_obj = new_obj;
                        record_best();
                    }
                }
            } else if (mv < 0.44) {
                // Guided Partner Shift
                int i = rng.next_int(0, N - 1);
                int u = pi[i];
                bool use_succ = (rng.next_double() < 0.5);
                const auto& plist = use_succ ? top_succ[u] : top_pred[u];
                if (!plist.empty()) {
                    int v = plist[rng.next_int(0, static_cast<int>(plist.size()) - 1)];
                    int pv = pos[v];
                    int j = use_succ ? (pv > i ? pv - 1 : pv) : (pv < i ? pv + 1 : pv);
                    if (j >= 0 && j < N && can_shift(i, j)) {
                        int64_t dG_m, dE_m;
                        __int128 dCost;
                        shift_delta(i, j, dG_m, dE_m, dCost);
                        double new_obj = compute_sa_obj(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost, pen_lambda);
                        double delta = new_obj - cur_obj;
                        if (delta >= 0.0 || rng.next_double() < exp(delta / T)) {
                            apply_shift(i, j, dG_m, dE_m, dCost);
                            cur_obj = new_obj;
                            record_best();
                        }
                    }
                }
            } else if (mv < 0.64) {
                int i = rng.next_int(0, N - 1);
                int lo = max(prop_l[pi[i]], i - span_shift);
                int hi = min(prop_r[pi[i]], i + span_shift);
                if (lo < hi) {
                    int j = rng.next_int(lo, hi);
                    if (can_shift(i, j)) {
                        int64_t dG_m, dE_m;
                        __int128 dCost;
                        shift_delta(i, j, dG_m, dE_m, dCost);
                        double new_obj = compute_sa_obj(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost, pen_lambda);
                        double delta = new_obj - cur_obj;
                        if (delta >= 0.0 || rng.next_double() < exp(delta / T)) {
                            apply_shift(i, j, dG_m, dE_m, dCost);
                            cur_obj = new_obj;
                            record_best();
                        }
                    }
                }
            } else if (mv < 0.84) {
                int i = rng.next_int(0, N - 2);
                int j = rng.next_int(i + 1, N - 1);
                if (can_swap(i, j)) {
                    int64_t dG_m, dE_m;
                    __int128 dCost;
                    swap_delta(i, j, dG_m, dE_m, dCost);
                    double new_obj = compute_sa_obj(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost, pen_lambda);
                    double delta = new_obj - cur_obj;
                    if (delta >= 0.0 || rng.next_double() < exp(delta / T)) {
                        apply_swap(i, j, dG_m, dE_m, dCost);
                        cur_obj = new_obj;
                        record_best();
                    }
                }
            } else if (mv < 0.94) {
                // Contiguous Block Shift (L = 2, 3, or 4)
                double rp = rng.next_double();
                int L = (rp < 0.55) ? 2 : ((rp < 0.85) ? 3 : 4);
                if (N > L) {
                    int i = rng.next_int(0, N - L);
                    int lo = max(0, i - 40);
                    int hi = min(N - L, i + 40);
                    if (lo < hi) {
                        int j = rng.next_int(lo, hi);
                        if (can_block_shift(i, L, j)) {
                            int64_t dG_m, dE_m;
                            __int128 dCost;
                            block_shift_delta(i, L, j, dG_m, dE_m, dCost);
                            double new_obj = compute_sa_obj(cur_G_m + dG_m, cur_E_m + dE_m, cur_cost + dCost, pen_lambda);
                            double delta = new_obj - cur_obj;
                            if (delta >= 0.0 || rng.next_double() < exp(delta / T)) {
                                apply_block_shift(i, L, j, dG_m, dE_m, dCost);
                                cur_obj = new_obj;
                                record_best();
                            }
                        }
                    }
                }
            } else {
                if (N >= 4) {
                    int i = rng.next_int(0, N - 3);
                    int j = rng.next_int(i + 2, min(N - 1, i + 14));
                    try_2opt(i, j, T, pen_lambda, cur_obj);
                }
            }

            if (iter - last_lns >= 4096ULL) {
                last_lns = iter;
                if (timer.elapsed() >= 3.60) break;
                if (cur_cost > B || rng.next_double() < 0.30) {
                    pi = best_pi;
                    rebuild_aux();
                    cur_obj = compute_sa_obj(cur_G_m, cur_E_m, cur_cost, pen_lambda);
                } else if (N >= 10 && rng.next_double() < 0.50) {
                    scatter_lns(rng.next_int(6, min(12, N / 3)));
                    cur_obj = compute_sa_obj(cur_G_m, cur_E_m, cur_cost, pen_lambda);
                } else if (N >= 6) {
                    int wlen = rng.next_int(4, min(N, 18));
                    int L = rng.next_int(0, N - wlen);
                    lns_window(L, L + wlen - 1);
                    cur_obj = compute_sa_obj(cur_G_m, cur_E_m, cur_cost, pen_lambda);
                }
            }
        }

        // Phase 3: Best-Shift Sweep + Exact Sliding-Window Bitmask DP (K <= 10) + Final Polish (until 4.08s)
        pi = best_pi;
        rebuild_aux();
        best_shift_polish(2);

        int K = min(N, 10);
        if (K >= 2) {
            for (int pass = 0; pass < 3 && timer.remaining() > 0.06; ++pass) {
                bool any_imp = false;
                int step = (N > 200) ? 4 : 2;
                for (int L = (pass % step); L + K <= N && timer.remaining() > 0.05; L += step) {
                    if (exact_window_dp(L, K)) any_imp = true;
                }
                if (N > K && timer.remaining() > 0.05) {
                    if (exact_window_dp(N - K, K)) any_imp = true;
                }
                if (!any_imp) break;
            }
        }
        best_shift_polish(1);
        local_polish(4);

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

    Solver2291AV4 solver;
    solver.solve();
    return 0;
}
