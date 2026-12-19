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
#include <vector>
using namespace std;namespace FastIO{static constexpr size_t BUF_SIZE=1<<20;static char buf[BUF_SIZE];static size_t buf_pos=0,buf_len=0;static inline int next_char(){
if(buf_pos>=buf_len){buf_len=fread(buf,1,BUF_SIZE,stdin);buf_pos=0;if(buf_len==0)return EOF;}return(unsigned char)(buf[buf_pos++]);}static inline bool skip_ws(int& c){
c=next_char();while (c != EOF && c <= ' ') c = next_char();return c!=EOF;}static inline long long read_ll(){int c;if(!skip_ws(c))return 0;long long v=0;
while (c >= '0' && c <= '9') {v = v * 10 + (c - '0');c=next_char();}return v;}static inline int read_int(){return(int)(read_ll());}static inline int32_t read_milli(){
int c;if(!skip_ws(c))return 0;int32_t ip=0;while (c >= '0' && c <= '9') {ip = ip * 10 + (c - '0');c=next_char();}int32_t fp=0;if (c == '.') {int mult=100;
c=next_char();while (c >= '0' && c <= '9') {fp += (c - '0') * mult;mult/=10;c=next_char();}}return ip*1000+fp;}}struct Timer{chrono::steady_clock::time_point start_tp;
double limit_sec;explicit Timer(double limit_s=4.05): start_tp(chrono::steady_clock::now()),limit_sec(limit_s){}inline double elapsed()const{return chrono::duration<double>(chrono::steady_clock::now()-start_tp).count();
}inline double remaining()const{return limit_sec-elapsed();}};struct XorShift64{uint64_t state;explicit XorShift64(uint64_t seed=88172645463325252ULL):state(seed){
}inline uint64_t next_u64(){uint64_t x=state;x^=x<<13;x^=x>>7;x^=x<<17;return state=x;}inline int next_int(int lo,int hi){if(hi<=lo)return lo;return lo+(int)(next_u64()%(uint64_t)(hi-lo+1));
}inline double next_double(){return(double)(next_u64()>>11)*(1.0/9007199254740992.0);}};struct Bitset512{uint64_t w[8];inline void clear(){memset(w,0,sizeof(w));
}inline void set(int b){w[b>>6]|=(1ULL<<(b&63));}inline void reset(int b){w[b>>6]&=~(1ULL<<(b&63));}inline bool test(int b)const{return(w[b>>6]>>(b&63))&1ULL;
}inline void or_with(const Bitset512& o){for(int i=0;i<8;++i)w[i]|=o.w[i];}inline bool intersects(const Bitset512& o)const{for(int i=0;i<8;++i){if(w[i]&o.w[i])return true;
}return false;}};class SolverV5Beam{private:Timer timer;XorShift64 rng;int N=0,M=0;long long L0=0,B=0;vector<int32_t> Q_m;vector<long long> O,pin,pout;
vector<int32_t> S_m,R_m;vector<vector<int>> adj,rev_adj;vector<uint8_t> has_edge;vector<int> orig_l,orig_r;vector<int> prop_l,prop_r;vector<int> topo_order;
vector<Bitset512> desc_bs;vector<Bitset512> anc_bs;static constexpr int TOP_K=16;vector<vector<int>> top_succ,top_pred;int64_t Q_sum_m=0;double U_val=0.0;
vector<int> pi,pos;vector<int> min_succ_pos,max_pred_pos;vector<__int128> P_O,P_pin;__int128 cur_cost=0;int64_t cur_G_m=0,cur_E_m=0;vector<int> best_pi;
double best_points=-1.0;__int128 best_cost=0;int64_t best_G_m=0;int W_act=0;bool has_feasible=false;vector<uint8_t> pen;vector<double> scat_dp;vector<int8_t> scat_par;
vector<__int128> scat_Omask;inline uint8_t mat_pen(int u,int v)const{return pen[u*N+v];}inline int32_t mat_S(int u,int v)const{return S_m[u*N+v];}inline int32_t mat_R(int u,int v)const{
return R_m[u*N+v];}inline bool edge_uv(int u,int v)const{return has_edge[u*N+v]!=0;}inline double compute_points(int64_t G_m,int64_t E_m,__int128 cost)const{
if(cost>B)return 0.0;double qg=(double)(Q_sum_m+G_m)*0.001;double quality=(U_val>0.0)?(qg/U_val):1.0;double e_val=(double)(E_m)*0.001;return 100.0*quality*exp(-(double)(cost)/(double)(B))*exp(-0.002*e_val);
}inline double compute_sa_obj(int64_t G_m,int64_t E_m,__int128 cost,double pen_lambda)const{double q_term=(U_val>0.0)?log(max(1e-18,(double)(Q_sum_m+G_m)*0.001)):0.0;
double c_ratio=(double)(cost)/(double)(B);double e_term=-0.002*((double)(E_m)*0.001);double obj=q_term-c_ratio+e_term;if(cost>B){double over=(double)(cost-B)/(double)(B);
double quad=(has_feasible&&(double)(best_cost)>0.96*(double)(B))?4.0:10.0;obj-=pen_lambda*(over+over*over*quad);}return obj;}void full_eval(const vector<int>& perm,__int128& out_cost,int64_t& out_G_m,int64_t& out_E_m)const{
__int128 ctx=L0,cost=0;int64_t G_m=0,E_m=0;int sz=(int)(perm.size());for(int k=0;k<sz;++k){int u=perm[k];cost+=(__int128)(pin[u])*ctx+(__int128)(pout[u])*O[u];
ctx+=O[u];if(k+1<sz){int v=perm[k+1];G_m+=mat_S(u,v);E_m+=mat_R(u,v);}}out_cost=cost;out_G_m=G_m;out_E_m=E_m;}void rebuild_aux(){P_O[0]=0;P_pin[0]=0;for(int k=0;k<N;++k){
int u=pi[k];pos[u]=k;P_O[k+1]=P_O[k]+O[u];P_pin[k+1]=P_pin[k]+pin[u];}for(int u=0;u<N;++u){int mn=N;for(int v:adj[u])mn=min(mn,pos[v]);min_succ_pos[u]=mn;
int mx=-1;for(int p:rev_adj[u])mx=max(mx,pos[p]);max_pred_pos[u]=mx;}full_eval(pi,cur_cost,cur_G_m,cur_E_m);}void update_prefix_range(int l_idx,int r_idx){
for(int k=l_idx;k<=r_idx;++k)pos[pi[k]]=k;for(int k=l_idx;k<N;++k){int u=pi[k];P_O[k+1]=P_O[k]+O[u];P_pin[k+1]=P_pin[k]+pin[u];}}inline void refresh_deg_bounds(int u){
int mn=N;for(int v:adj[u])mn=min(mn,pos[v]);min_succ_pos[u]=mn;int mx=-1;for(int p:rev_adj[u])mx=max(mx,pos[p]);max_pred_pos[u]=mx;for(int v:adj[u]){int m2=-1;
for(int p:rev_adj[v])m2=max(m2,pos[p]);max_pred_pos[v]=m2;}for(int p:rev_adj[u]){int m2=N;for(int v:adj[p])m2=min(m2,pos[v]);min_succ_pos[p]=m2;}}void record_best(){
if(cur_cost<=B){double pts=compute_points(cur_G_m,cur_E_m,cur_cost);if(!has_feasible||pts>best_points){best_points=pts;best_cost=cur_cost;best_G_m=cur_G_m;
best_pi=pi;has_feasible=true;}}}void propagate_constraints(){prop_l=orig_l;prop_r=orig_r;vector<int> indeg(N,0);for(int u=0;u<N;++u){for(int v:adj[u])indeg[v]++;
}vector<int> q;q.reserve(N);for(int u=0;u<N;++u){if(indeg[u]==0)q.push_back(u);}topo_order.clear();topo_order.reserve(N);for(size_t head=0;head<q.size();++head){
int u=q[head];topo_order.push_back(u);for(int v:adj[u]){if(--indeg[v]==0)q.push_back(v);}}for(int it=0;it<4;++it){for(int u:topo_order){for(int v:adj[u])prop_l[v]=max(prop_l[v],prop_l[u]+1);
}for(int i=N-1;i>=0;--i){int u=topo_order[i];for(int v:adj[u])prop_r[u]=min(prop_r[u],prop_r[v]-1);}}desc_bs.assign(N,Bitset512{});anc_bs.assign(N,Bitset512{});
for(int i=N-1;i>=0;--i){int u=topo_order[i];desc_bs[u].clear();for(int v:adj[u]){desc_bs[u].set(v);desc_bs[u].or_with(desc_bs[v]);}}for(int i=0;i<N;++i){
int u=topo_order[i];anc_bs[u].clear();for(int p:rev_adj[u]){anc_bs[u].set(p);anc_bs[u].or_with(anc_bs[p]);}}W_act=0;for(int k=0;k<N;++k){int cnt_k=0;for(int a=0;a<N;++a){
if(prop_l[a]<=k&&k<=prop_r[a])++cnt_k;}W_act=max(W_act,cnt_k);}}void build_top_partners(){top_succ.assign(N,{});top_pred.assign(N,{});double alpha=(U_val>0.0)?(1.0/max(1.0,(double)(Q_sum_m)*0.001+20.0*(N-1))): 0.0;
vector<double> w_mat((size_t)(N)*N,-1e18);for(int i=0;i<N;++i){for(int j=0;j<N;++j){if(i!=j&&!edge_uv(j,i)){w_mat[(size_t)(i)*N+j] =alpha*((double)(mat_S(i,j))*0.001)-0.002*((double)(mat_R(i,j))*0.001);
}}}vector<double> u_pot(N,0.0),v_pot(N,0.0);for(int it=0;it<12;++it){for(int i=0;i<N;++i){double mx=-1e18;const double* wi=&w_mat[(size_t)(i)*N];for(int j=0;j<N;++j){
if(wi[j]>-1e17)mx=max(mx,wi[j]-v_pot[j]);}if(mx>-1e17)u_pot[i]=0.5*u_pot[i]+0.5*mx;}for(int j=0;j<N;++j){double mx=-1e18;for(int i=0;i<N;++i){double w=w_mat[(size_t)(i)*N+j];
if(w>-1e17)mx=max(mx,w-u_pot[i]);}if(mx>-1e17)v_pot[j]=0.5*v_pot[j]+0.5*mx;}}for(int u=0;u<N;++u){vector<pair<double,int>> cs,cp;cs.reserve(N);cp.reserve(N);
for(int v=0;v<N;++v){if(u==v)continue;double w_uv=w_mat[(size_t)(u)*N+v];if(w_uv>-1e17){cs.push_back({w_uv-u_pot[u]-v_pot[v],v});}double w_vu=w_mat[(size_t)(v)*N+u];
if(w_vu>-1e17){cp.push_back({w_vu-u_pot[v]-v_pot[u],v});}}int ks=min(TOP_K,(int)(cs.size()));if(ks>0){partial_sort(cs.begin(),cs.begin()+ks,cs.end(),[](const auto& a,const auto& b){return a.first>b.first;});
for(int i=0;i<ks;++i)top_succ[u].push_back(cs[i].second);}int kp=min(TOP_K,(int)(cp.size()));if(kp>0){partial_sort(cp.begin(),cp.begin()+kp,cp.end(),[](const auto& a,const auto& b){return a.first>b.first;});
for(int i=0;i<kp;++i)top_pred[u].push_back(cp[i].second);}}}void run_frontier_beam_search(double deadline_sec,bool global_mode){if(timer.elapsed()>=deadline_sec)return;
vector<int> wspt_order(N);for(int i=0;i<N;++i)wspt_order[i]=i;sort(wspt_order.begin(),wspt_order.end(),[&](int a,int b){__int128 lhs=(__int128)(pin[a])*O[b];__int128 rhs=(__int128)(pin[b])*O[a];if(lhs!=rhs)return lhs>rhs;if(pin[a]!=pin[b])return pin[a]>pin[b];if(O[a]!=O[b])return O[a]<O[b];return a<b;});
vector<int> wspt_rank(N);for(int r=0;r<N;++r)wspt_rank[wspt_order[r]]=r;vector<Bitset512> direct_anc_wspt(N);for(int r=0;r<N;++r){direct_anc_wspt[r].clear();
int u=wspt_order[r];for(int p:rev_adj[u])direct_anc_wspt[r].set(wspt_rank[p]);}__int128 c_min_128=0,pref_o_128=L0;for(int r=0;r<N;++r){int u=wspt_order[r];
c_min_128+=(__int128)(pin[u])*pref_o_128 +(__int128)(pout[u])*O[u];pref_o_128+=O[u];}vector<uint64_t> zobrist(N);for(int r=0;r<N;++r)zobrist[r]=rng.next_u64();
int words=(N+63)>>6;vector<Bitset512> active_mask(N);vector<int> max_r_ak(N);for(int k=0;k<N;++k){active_mask[k].clear();int mx_r=k;for(int r=0;r<N;++r){
int u=wspt_order[r];if(prop_l[u]<=k&&k<=prop_r[u]){active_mask[k].set(r);if(prop_r[u]>mx_r)mx_r=prop_r[u];}}max_r_ak[k]=mx_r;}Bitset512 init_unplaced;
init_unplaced.clear();uint64_t init_hash=0;for(int r=0;r<N;++r){init_unplaced.set(r);init_hash^=zobrist[r];}double wE=0.002*0.001;double wC=1.0/(double)(B);
vector<double> best_out_s;if(!global_mode){best_out_s.assign(N,0.0);for(int u=0;u<N;++u){double mx=0.0;for(int v=0;v<N;++v){if(u!=v&&!edge_uv(v,u))mx=max(mx,(double)(mat_S(u,v))*0.001);
}best_out_s[u]=mx;}}struct BeamCfg{double beta_eff,eta;int width;};BeamCfg wspt_cfgs[]={{1.0,0.15,160},{0.2,0.20,144},{2.5,0.05,160},{0.5,0.30,144},{4.5,0.00,128}
,{1.6,0.50,128},};BeamCfg gf_cfgs[]={{1.0,0.0,512},{1.0,0.0,1024},{0.35,0.0,768},{2.20,0.0,768},{0.70,0.0,1024},};int n_cfgs=global_mode?5:6;struct BackNode{
int16_t last_u;int32_t parent;};struct FState{Bitset512 unplaced;uint64_t hash;double f_score,g_score,rem_in;__int128 regret;int16_t last_u;int32_t parent;
};struct FCand{uint64_t hash;double f_score,g_score,rem_in;__int128 regret;int32_t parent;int16_t r,last_u;};vector<double> best_in(N,0.0);vector<int> cnt(N),base_acc(N),min_slack(N+1);
vector<__int128> base_pref_pin(N),base_pref_O(N);uint64_t act_w[8];vector<int> cand_perm(N);for(int s=0;s<n_cfgs&&timer.elapsed()<deadline_sec;++s){const auto& cfg=global_mode?gf_cfgs[s]:wspt_cfgs[s];
int bw=(!global_mode&&N>300)?min(cfg.width,128):cfg.width;int64_t ref_G_m=(global_mode&&has_feasible)?best_G_m:40000LL*(N-1);double alpha=(U_val>0.0)?(1.0/max(1.0,(double)(Q_sum_m+ref_G_m)*0.001)): 0.0;
double H_init=0.0;if(global_mode){for(int v=0;v<N;++v){double mx=-1e18;for(int p=0;p<N;++p){if(p==v||desc_bs[v].test(p))continue;if(max(prop_l[p],prop_l[v]-1)>min(prop_r[p],prop_r[v]-1))continue;
double w=alpha*((double)(mat_S(p,v))*0.001)-wE*(double)(mat_R(p,v));if(w>mx)mx=w;}best_in[v]=(prop_l[v]==0)?max(0.0,mx):((mx>-1e17)?mx:0.0);H_init+=best_in[v];
}}vector<vector<BackNode>> back_layers(N);vector<FState> cur_layer;cur_layer.push_back({init_unplaced,init_hash,H_init,0.0,H_init,0,-1,-1});bool ok=true;
for(int k=0;k<N;++k){if(timer.elapsed()>=deadline_sec){ok=false;break;}for(int d=k;d<N;++d)base_acc[d]=0;__int128 cur_bp=0,cur_bo=0;for(int r=0;r<N;++r){
base_pref_pin[r]=cur_bp;base_pref_O[r]=cur_bo;int u=wspt_order[r];if(prop_l[u]>k){cur_bp+=pin[u];cur_bo+=O[u];int dr=max(k,prop_r[u]);base_acc[dr]++;}
}for(int d=k+1;d<N;++d)base_acc[d]+=base_acc[d-1];min_slack[N]=N;for(int d=N-1;d>=k;--d){min_slack[d]=min(min_slack[d+1],(d-k+1)-base_acc[d]);}vector<FCand> cands;
cands.reserve(cur_layer.size()*10);for(int p_idx=0;p_idx<(int)(cur_layer.size());++p_idx){const auto& st=cur_layer[p_idx];memset(cnt.data()+k,0,sizeof(int)*(size_t)(max_r_ak[k]-k+1));
int act_cnt=0,max_dr=k;for(int wi=0;wi<words;++wi){uint64_t m=st.unplaced.w[wi]&active_mask[k].w[wi];act_w[wi]=m;while(m){int b=__builtin_ctzll(m);m&=m-1;
int r=(wi<<6)+b;int dr=max(k,prop_r[wspt_order[r]]);cnt[dr]++;act_cnt++;if(dr>max_dr)max_dr=dr;}}int acc=0,max_allowed_r=N-1;bool hall_ok=true;for(int d=k;d<=max_dr;++d){
acc+=cnt[d];int tot_acc=acc+base_acc[d];int cap=d-k+1;if(tot_acc>cap){hall_ok=false;break;}if(tot_acc==cap&&max_allowed_r==N-1)max_allowed_r=d;}if(hall_ok&&max_dr+1<N&&act_cnt>min_slack[max_dr+1])hall_ok=false;
if(!hall_ok)continue;__int128 pref_pin=0,pref_O=0;for(int wi=0;wi<words;++wi){uint64_t m=act_w[wi];while(m){int b=__builtin_ctzll(m);m&=m-1;int r=(wi<<6)+b;
int u=wspt_order[r];if(prop_r[u]<=max_allowed_r&&!direct_anc_wspt[r].intersects(st.unplaced)){__int128 dreg=(__int128)(O[u])*(pref_pin+base_pref_pin[r])-(__int128)(pin[u])*(pref_O+base_pref_O[r]);
__int128 new_reg=st.regret+dreg;if(c_min_128+new_reg<=(__int128)(B)){double edge_sc=0.0;if(st.last_u>=0){edge_sc=alpha*((double)(mat_S(st.last_u,u))*0.001)-wE*(double)(mat_R(st.last_u,u));
}double bonus=global_mode?0.0: cfg.eta*(0.001/(double)(prop_r[u]-k+1)+alpha*best_out_s[u]);double new_g=st.g_score+edge_sc-cfg.beta_eff*wC*(double)(dreg)+bonus;
double new_rem=global_mode?(st.rem_in-best_in[u]):0.0;double new_f=new_g+new_rem;cands.push_back({st.hash^zobrist[r],new_f,new_g,new_rem,new_reg,p_idx,(int16_t)(r),(int16_t)(u)});
}}pref_pin+=pin[u];pref_O+=O[u];}}}if(cands.empty()){ok=false;break;}sort(cands.begin(),cands.end(),[&](const FCand& a,const FCand& b){if(a.hash!=b.hash)return a.hash<b.hash;if(global_mode&&a.last_u!=b.last_u)return a.last_u<b.last_u;return a.f_score>b.f_score;});
int w_idx=0;for(int i=0;i<(int)(cands.size());++i){if(w_idx==0||cands[i].hash!=cands[w_idx-1].hash ||(global_mode&&cands[i].last_u!=cands[w_idx-1].last_u)){
cands[w_idx++]=cands[i];}}cands.resize(w_idx);if(global_mode&&(int)(cands.size())>bw){sort(cands.begin(),cands.end(),[](const FCand& a,const FCand& b){if(a.hash!=b.hash)return a.hash<b.hash;return a.f_score>b.f_score;});
int kept=0,run_cnt=0;vector<FCand> extra;uint64_t prev_h=0;for(int i=0;i<(int)(cands.size());++i){if(i==0||cands[i].hash!=prev_h){prev_h=cands[i].hash;
run_cnt=1;}else{run_cnt++;}if(run_cnt<=8)cands[kept++]=cands[i];else extra.push_back(cands[i]);}cands.resize(kept);if(kept<bw&&!extra.empty()){int need=min(bw-kept,(int)(extra.size()));
nth_element(extra.begin(),extra.begin()+need,extra.end(),[](const FCand& a,const FCand& b){return a.f_score>b.f_score;});cands.insert(cands.end(),extra.begin(),extra.begin()+need);
}}if((int)(cands.size())>bw){nth_element(cands.begin(),cands.begin()+bw,cands.end(),[](const FCand& a,const FCand& b){return a.f_score>b.f_score;});cands.resize(bw);
}vector<FState> nxt_layer;nxt_layer.reserve(cands.size());back_layers[k].resize(cands.size());for(int i=0;i<(int)(cands.size());++i){const auto& c=cands[i];
FState ns;ns.unplaced=cur_layer[c.parent].unplaced;ns.unplaced.reset(c.r);ns.hash=c.hash;ns.f_score=c.f_score;ns.g_score=c.g_score;ns.rem_in=c.rem_in;
ns.regret=c.regret;ns.last_u=c.last_u;ns.parent=c.parent;nxt_layer.push_back(ns);back_layers[k][i]={c.last_u,c.parent};}cur_layer=std::move(nxt_layer);
}if(ok&&!cur_layer.empty()){vector<int> ord(cur_layer.size());for(size_t i=0;i<ord.size();++i)ord[i]=(int)(i);int top_check=min(global_mode?3:2,(int)(ord.size()));
partial_sort(ord.begin(),ord.begin()+top_check,ord.end(),[&](int a,int b){return cur_layer[a].g_score>cur_layer[b].g_score;});for(int t=0;t<top_check&&timer.elapsed()<deadline_sec;++t){
int cur=ord[t];for(int k=N-1;k>=0;--k){cand_perm[k]=back_layers[k][cur].last_u;cur=back_layers[k][cur].parent;}pi=cand_perm;rebuild_aux();if(cur_cost<=B){
local_polish(2);if((global_mode?t<2:t==0)&&timer.elapsed()<deadline_sec)best_shift_polish(1);if(global_mode&&t==0&&timer.elapsed()<deadline_sec)block_relocate_polish(24,1);
}}}}}bool build_initial(double w_wspt,double w_collab,double w_risk,double w_edf,double noise,vector<int>& out_perm){out_perm.clear();out_perm.reserve(N);
vector<int> indeg(N,0);for(int u=0;u<N;++u){for(int v:adj[u])indeg[v]++;}vector<int> ready;ready.reserve(N);for(int u=0;u<N;++u){if(indeg[u]==0)ready.push_back(u);
}vector<uint8_t> used(N,0);int prev_u=-1;for(int k=0;k<N;++k){for(int u=0;u<N;++u){if(!used[u]&&prop_r[u]<k)return false;}int urgent_u=-1,urgent_cnt=0;
for(int u:ready){if(prop_l[u]<=k&&prop_r[u]==k){urgent_u=u;urgent_cnt++;}}if(urgent_cnt>1)return false;int best_u=-1;if(urgent_cnt==1){best_u=urgent_u;
}else{double best_sc=-1e30;for(int u:ready){if(prop_l[u]>k||prop_r[u]<k)continue;double wspt=(double)(pin[u])/max(1.0,(double)(O[u]));double slack=(double)(prop_r[u]-k+1);
double edf_b=100.0/slack;double g_val=(prev_u>=0)?((double)(mat_S(prev_u,u))*0.001):0.0;double r_val=(prev_u>=0)?((double)(mat_R(prev_u,u))*0.001):0.0;
double sc=w_wspt*wspt+w_collab*g_val-w_risk*r_val+w_edf*edf_b +noise*rng.next_double();if(sc>best_sc){best_sc=sc;best_u=u;}}}if(best_u==-1)return false;
out_perm.push_back(best_u);used[best_u]=1;prev_u=best_u;for(size_t i=0;i<ready.size();++i){if(ready[i]==best_u){ready[i]=ready.back();ready.pop_back();
break;}}for(int v:adj[best_u]){if(--indeg[v]==0)ready.push_back(v);}}return(int)(out_perm.size())==N;}inline bool can_adj_swap(int k)const{int u=pi[k],v=pi[k+1];
return(k+1<=prop_r[u])&&(k>=prop_l[v])&&!edge_uv(u,v);}inline void adj_swap_delta(int k,int64_t& dG_m,int64_t& dE_m,__int128& dCost)const{int u=pi[k],v=pi[k+1];
dCost=(__int128)(pin[u])*O[v]-(__int128)(pin[v])*O[u];dG_m=(int64_t)(mat_S(v,u))-mat_S(u,v);dE_m=(int64_t)(mat_R(v,u))-mat_R(u,v);if(k>0){int p=pi[k-1];
dG_m+=(int64_t)(mat_S(p,v))-mat_S(p,u);dE_m+=(int64_t)(mat_R(p,v))-mat_R(p,u);}if(k+2<N){int nx=pi[k+2];dG_m+=(int64_t)(mat_S(u,nx))-mat_S(v,nx);dE_m+=(int64_t)(mat_R(u,nx))-mat_R(v,nx);
}}inline void apply_adj_swap(int k,int64_t dG_m,int64_t dE_m,__int128 dCost){int u=pi[k],v=pi[k+1];pi[k]=v;pi[k+1]=u;pos[v]=k;pos[u]=k+1;P_O[k+1]=P_O[k]+O[v];
P_pin[k+1]=P_pin[k]+pin[v];cur_G_m+=dG_m;cur_E_m+=dE_m;cur_cost+=dCost;refresh_deg_bounds(u);refresh_deg_bounds(v);}inline bool can_swap(int i,int j)const{
if(i>=j)return false;int u=pi[i],v=pi[j];if(j<prop_l[u]||j>prop_r[u])return false;if(i<prop_l[v]||i>prop_r[v])return false;return(j<min_succ_pos[u])&&(i>max_pred_pos[v]);
}inline void swap_delta(int i,int j,int64_t& dG_m,int64_t& dE_m,__int128& dCost)const{if(j==i+1){adj_swap_delta(i,dG_m,dE_m,dCost);return;}int u=pi[i],v=pi[j];
__int128 sumO=P_O[j]-P_O[i+1];__int128 sumPin=P_pin[j]-P_pin[i+1];dCost=(__int128)(O[v]-O[u])*sumPin +(__int128)(pin[u]-pin[v])*sumO +(__int128)(pin[u])*O[v]-(__int128)(pin[v])*O[u];
dG_m=0;dE_m=0;if(i>0){dG_m+=(int64_t)(mat_S(pi[i-1],v))-mat_S(pi[i-1],u);dE_m+=(int64_t)(mat_R(pi[i-1],v))-mat_R(pi[i-1],u);}dG_m+=(int64_t)(mat_S(v,pi[i+1]))-mat_S(u,pi[i+1]);
dE_m+=(int64_t)(mat_R(v,pi[i+1]))-mat_R(u,pi[i+1]);dG_m+=(int64_t)(mat_S(pi[j-1],u))-mat_S(pi[j-1],v);dE_m+=(int64_t)(mat_R(pi[j-1],u))-mat_R(pi[j-1],v);
if(j+1<N){dG_m+=(int64_t)(mat_S(u,pi[j+1]))-mat_S(v,pi[j+1]);dE_m+=(int64_t)(mat_R(u,pi[j+1]))-mat_R(v,pi[j+1]);}}inline void apply_swap(int i,int j,int64_t dG_m,int64_t dE_m,__int128 dCost){
int u=pi[i],v=pi[j];pi[i]=v;pi[j]=u;update_prefix_range(i,j);cur_G_m+=dG_m;cur_E_m+=dE_m;cur_cost+=dCost;refresh_deg_bounds(u);refresh_deg_bounds(v);}
bool can_shift(int i,int j)const{if(i==j)return false;int u=pi[i];if(j<prop_l[u]||j>prop_r[u])return false;if(j>i){if(j>=min_succ_pos[u])return false;
for(int k=i+1;k<=j;++k){if(k-1<prop_l[pi[k]])return false;}}else{if(j<=max_pred_pos[u])return false;for(int k=j;k<i;++k){if(k+1>prop_r[pi[k]])return false;
}}return true;}inline void shift_delta(int i,int j,int64_t& dG_m,int64_t& dE_m,__int128& dCost)const{int u=pi[i];dG_m=0;dE_m=0;if(j>i){__int128 sumO=P_O[j+1]-P_O[i+1];
__int128 sumPin=P_pin[j+1]-P_pin[i+1];dCost=(__int128)(pin[u])*sumO-(__int128)(O[u])*sumPin;if(i>0){dG_m-=mat_S(pi[i-1],u);dE_m-=mat_R(pi[i-1],u);}dG_m-=mat_S(u,pi[i+1]);
dE_m-=mat_R(u,pi[i+1]);if(i>0){dG_m+=mat_S(pi[i-1],pi[i+1]);dE_m+=mat_R(pi[i-1],pi[i+1]);}dG_m+=mat_S(pi[j],u);dE_m+=mat_R(pi[j],u);if(j+1<N){dG_m-=mat_S(pi[j],pi[j+1]);
dE_m-=mat_R(pi[j],pi[j+1]);dG_m+=mat_S(u,pi[j+1]);dE_m+=mat_R(u,pi[j+1]);}}else{__int128 sumO=P_O[i]-P_O[j];__int128 sumPin=P_pin[i]-P_pin[j];dCost=(__int128)(O[u])*sumPin-(__int128)(pin[u])*sumO;
dG_m-=mat_S(pi[i-1],u);dE_m-=mat_R(pi[i-1],u);if(i+1<N){dG_m-=mat_S(u,pi[i+1]);dE_m-=mat_R(u,pi[i+1]);dG_m+=mat_S(pi[i-1],pi[i+1]);dE_m+=mat_R(pi[i-1],pi[i+1]);
}if(j>0){dG_m-=mat_S(pi[j-1],pi[j]);dE_m-=mat_R(pi[j-1],pi[j]);dG_m+=mat_S(pi[j-1],u);dE_m+=mat_R(pi[j-1],u);}dG_m+=mat_S(u,pi[j]);dE_m+=mat_R(u,pi[j]);
}}inline void apply_shift(int i,int j,int64_t dG_m,int64_t dE_m,__int128 dCost){int u=pi[i];int lo=min(i,j),hi=max(i,j);if(j>i){for(int k=i;k<j;++k)pi[k]=pi[k+1];
}else{for(int k=i;k>j;--k)pi[k]=pi[k-1];}pi[j]=u;update_prefix_range(lo,hi);cur_G_m+=dG_m;cur_E_m+=dE_m;cur_cost+=dCost;for(int k=lo;k<=hi;++k)refresh_deg_bounds(pi[k]);
}bool can_block_shift(int i,int L,int j)const{if(i==j||i+L>N||j<0||j+L>N)return false;for(int t=0;t<L;++t){int u=pi[i+t];int np=j+t;if(np<prop_l[u]||np>prop_r[u])return false;
}if(j>i){int end_k=j+L-1;for(int k=i+L;k<=end_k;++k){int w=pi[k];if(k-L<prop_l[w])return false;for(int t=0;t<L;++t){if(edge_uv(pi[i+t],w))return false;
}}}else{for(int k=j;k<i;++k){int w=pi[k];if(k+L>prop_r[w])return false;for(int t=0;t<L;++t){if(edge_uv(w,pi[i+t]))return false;}}}return true;}inline void block_shift_delta(int i,int L,int j,int64_t& dG_m,int64_t& dE_m,__int128& dCost)const{
__int128 blkO=P_O[i+L]-P_O[i];__int128 blkPin=P_pin[i+L]-P_pin[i];int first_u=pi[i],last_u=pi[i+L-1];dG_m=0;dE_m=0;if(j>i){int end_k=j+L-1;__int128 midO=P_O[end_k+1]-P_O[i+L];
__int128 midPin=P_pin[end_k+1]-P_pin[i+L];dCost=blkPin*midO-blkO*midPin;if(i>0){dG_m-=mat_S(pi[i-1],first_u);dE_m-=mat_R(pi[i-1],first_u);}dG_m-=mat_S(last_u,pi[i+L]);
dE_m-=mat_R(last_u,pi[i+L]);if(i>0){dG_m+=mat_S(pi[i-1],pi[i+L]);dE_m+=mat_R(pi[i-1],pi[i+L]);}dG_m+=mat_S(pi[end_k],first_u);dE_m+=mat_R(pi[end_k],first_u);
if(end_k+1<N){dG_m-=mat_S(pi[end_k],pi[end_k+1]);dE_m-=mat_R(pi[end_k],pi[end_k+1]);dG_m+=mat_S(last_u,pi[end_k+1]);dE_m+=mat_R(last_u,pi[end_k+1]);}}
else{__int128 midO=P_O[i]-P_O[j];__int128 midPin=P_pin[i]-P_pin[j];dCost=blkO*midPin-blkPin*midO;dG_m-=mat_S(pi[i-1],first_u);dE_m-=mat_R(pi[i-1],first_u);
if(i+L<N){dG_m-=mat_S(last_u,pi[i+L]);dE_m-=mat_R(last_u,pi[i+L]);dG_m+=mat_S(pi[i-1],pi[i+L]);dE_m+=mat_R(pi[i-1],pi[i+L]);}if(j>0){dG_m-=mat_S(pi[j-1],pi[j]);
dE_m-=mat_R(pi[j-1],pi[j]);dG_m+=mat_S(pi[j-1],first_u);dE_m+=mat_R(pi[j-1],first_u);}dG_m+=mat_S(last_u,pi[j]);dE_m+=mat_R(last_u,pi[j]);}}void apply_block_shift(int i,int L,int j,int64_t dG_m,int64_t dE_m,__int128 dCost){
vector<int> buf(L);for(int t=0;t<L;++t)buf[t]=pi[i+t];int lo=min(i,j),hi=max(i+L-1,j+L-1);if(j>i){int shift_cnt=j-i;for(int k=0;k<shift_cnt;++k)pi[i+k]=pi[i+L+k];
}else{int shift_cnt=i-j;for(int k=shift_cnt-1;k>=0;--k)pi[j+L+k]=pi[j+k];}for(int t=0;t<L;++t)pi[j+t]=buf[t];update_prefix_range(lo,hi);cur_G_m+=dG_m;
cur_E_m+=dE_m;cur_cost+=dCost;for(int k=lo;k<=hi;++k)refresh_deg_bounds(pi[k]);}bool try_2opt(int i,int j,double T,double pen_lambda,double& cur_obj){
if(j-i<2)return false;for(int a=i;a<=j;++a){int u=pi[a];int np=i+(j-a);if(np<prop_l[u]||np>prop_r[u])return false;}for(int a=i;a<j;++a){for(int b=a+1;b<=j;++b){
if(edge_uv(pi[a],pi[b]))return false;}}int64_t dG_m=0,dE_m=0;if(i>0){dG_m+=(int64_t)(mat_S(pi[i-1],pi[j]))-mat_S(pi[i-1],pi[i]);dE_m+=(int64_t)(mat_R(pi[i-1],pi[j]))-mat_R(pi[i-1],pi[i]);
}if(j+1<N){dG_m+=(int64_t)(mat_S(pi[i],pi[j+1]))-mat_S(pi[j],pi[j+1]);dE_m+=(int64_t)(mat_R(pi[i],pi[j+1]))-mat_R(pi[j],pi[j+1]);}for(int k=i;k<j;++k){
dG_m+=(int64_t)(mat_S(pi[k+1],pi[k]))-mat_S(pi[k],pi[k+1]);dE_m+=(int64_t)(mat_R(pi[k+1],pi[k]))-mat_R(pi[k],pi[k+1]);}__int128 dCost=0;__int128 ctx=L0+P_O[i];
for(int k=j;k>=i;--k){int u=pi[k];dCost+=(__int128)(pin[u])*ctx;ctx+=O[u];}__int128 old_ctx=L0+P_O[i];for(int k=i;k<=j;++k){int u=pi[k];dCost-=(__int128)(pin[u])*old_ctx;
old_ctx+=O[u];}double new_obj=compute_sa_obj(cur_G_m+dG_m,cur_E_m+dE_m,cur_cost+dCost,pen_lambda);double delta=new_obj-cur_obj;if(delta>=0.0||rng.next_double()<exp(delta/T)){
reverse(pi.begin()+i,pi.begin()+j+1);update_prefix_range(i,j);cur_G_m+=dG_m;cur_E_m+=dE_m;cur_cost+=dCost;for(int k=i;k<=j;++k)refresh_deg_bounds(pi[k]);
cur_obj=new_obj;record_best();return true;}return false;}bool try_double_bridge_fast(int max_trials,double min_ratio,bool do_polish,bool pick_diverse=false){
if(N<8)return false;static const int perms[7][4]={{2,1,0,3},{1,3,0,2},{3,2,1,0},{2,3,0,1},{1,0,3,2},{1,2,3,0},{3,0,1,2},};double cur_pts=compute_points(cur_G_m,cur_E_m,cur_cost);
int max_span=min(N,max(16,min(112,W_act*2)));int min_span=pick_diverse?min(max_span,max(12,min(28,W_act))):min(N,8);struct DBMove{int c0,c4,pidx;int b[5];
int64_t dG,dE;__int128 dC;double pts;};vector<DBMove> pool;if(pick_diverse)pool.reserve(8);DBMove best_mv{};best_mv.pidx=-1;best_mv.pts=cur_pts*min_ratio;
for(int tr=0;tr<max_trials;++tr){int span=rng.next_int(min_span,max_span);int c0=(N>span)?rng.next_int(0,N-span):0;int c4=c0+span;int pts[3];for(int t=0;t<3;++t)pts[t]=rng.next_int(c0+1,c4-1);
sort(pts,pts+3);if(pts[0]==c0||pts[0]==pts[1]||pts[1]==pts[2]||pts[2]==c4)continue;int b[5]={c0,pts[0],pts[1],pts[2],c4};int len[4],max_rs[4],max_ls[4],first_u[4],last_u[4];
__int128 O_blk[4],pin_blk[4];Bitset512 blk_bs[4],desc_blk[4];for(int t=0;t<4;++t){len[t]=b[t+1]-b[t];O_blk[t]=P_O[b[t+1]]-P_O[b[t]];pin_blk[t]=P_pin[b[t+1]]-P_pin[b[t]];
first_u[t]=pi[b[t]];last_u[t]=pi[b[t+1]-1];int mr=N,ml=N;blk_bs[t].clear();desc_blk[t].clear();for(int k=b[t];k<b[t+1];++k){int u=pi[k];mr=min(mr,prop_r[u]-k);
ml=min(ml,k-prop_l[u]);blk_bs[t].set(u);desc_blk[t].or_with(desc_bs[u]);}max_rs[t]=mr;max_ls[t]=ml;}bool conflict[4][4]={};for(int a=0;a<4;++a){for(int c=a+1;c<4;++c){
conflict[a][c]=desc_blk[a].intersects(blk_bs[c]);}}int prev_ext=(c0>0)?pi[c0-1]:-1;int next_ext=(c4<N)?pi[c4]:-1;int64_t old_jG=0,old_jE=0;if(prev_ext>=0){
old_jG+=mat_S(prev_ext,first_u[0]);old_jE+=mat_R(prev_ext,first_u[0]);}for(int t=0;t<3;++t){old_jG+=mat_S(last_u[t],first_u[t+1]);old_jE+=mat_R(last_u[t],first_u[t+1]);
}if(next_ext>=0){old_jG+=mat_S(last_u[3],next_ext);old_jE+=mat_R(last_u[3],next_ext);}for(int p_idx=0;p_idx<7;++p_idx){const int* ord=perms[p_idx];bool ok=true;
int new_start=c0;for(int idx=0;idx<4;++idx){int t=ord[idx];int sh=new_start-b[t];if((sh>0&&sh>max_rs[t])||(sh<0&&-sh>max_ls[t])){ok=false;break;}new_start+=len[t];
}if(!ok)continue;__int128 dC=0;for(int i=0;i<4&&ok;++i){for(int j=i+1;j<4;++j){if(ord[i]>ord[j]){int a=ord[j],b_id=ord[i];if(conflict[a][b_id]){ok=false;
break;}dC+=pin_blk[a]*O_blk[b_id]-pin_blk[b_id]*O_blk[a];}}}if(!ok||cur_cost+dC>B)continue;int64_t new_jG=0,new_jE=0;if(prev_ext>=0){new_jG+=mat_S(prev_ext,first_u[ord[0]]);
new_jE+=mat_R(prev_ext,first_u[ord[0]]);}for(int t=0;t<3;++t){new_jG+=mat_S(last_u[ord[t]],first_u[ord[t+1]]);new_jE+=mat_R(last_u[ord[t]],first_u[ord[t+1]]);
}if(next_ext>=0){new_jG+=mat_S(last_u[ord[3]],next_ext);new_jE+=mat_R(last_u[ord[3]],next_ext);}int64_t dG=new_jG-old_jG;int64_t dE=new_jE-old_jE;double npts=compute_points(cur_G_m+dG,cur_E_m+dE,cur_cost+dC);
if(npts>cur_pts*min_ratio+(min_ratio>=1.0?1e-13:-1e-13)){DBMove mv{c0,c4,p_idx,{b[0],b[1],b[2],b[3],b[4]},dG,dE,dC,npts};if(pick_diverse&&npts<=cur_pts+1e-13){
if((int)(pool.size())<16)pool.push_back(mv);}if(npts>best_mv.pts+(min_ratio>=1.0?1e-13:-1e-13))best_mv=mv;}}}if(pick_diverse&&best_mv.pts<=cur_pts+1e-13&&!pool.empty()){
best_mv=pool[rng.next_int(0,(int)(pool.size())-1)];}if(best_mv.pidx==-1)return false;const int* ord=perms[best_mv.pidx];vector<int> buf;buf.reserve(best_mv.c4-best_mv.c0);
for(int idx=0;idx<4;++idx){int t=ord[idx];for(int k=best_mv.b[t];k<best_mv.b[t+1];++k)buf.push_back(pi[k]);}for(int k=best_mv.c0;k<best_mv.c4;++k)pi[k]=buf[k-best_mv.c0];
update_prefix_range(best_mv.c0,best_mv.c4-1);cur_G_m+=best_mv.dG;cur_E_m+=best_mv.dE;cur_cost+=best_mv.dC;for(int k=best_mv.c0;k<best_mv.c4;++k)refresh_deg_bounds(pi[k]);
record_best();if(do_polish){best_shift_polish(1);block_relocate_polish(28,1);sop_3opt_polish(1);}return true;}inline int64_t shift_pen_delta(int i,int j)const{
int u=pi[i];int64_t dp=0;if(j>i){if(i>0)dp+=(int64_t)(mat_pen(pi[i-1],pi[i+1]))-mat_pen(pi[i-1],u);dp+=(int64_t)(mat_pen(pi[j],u))-mat_pen(u,pi[i+1]);
if(j+1<N)dp+=(int64_t)(mat_pen(u,pi[j+1]))-mat_pen(pi[j],pi[j+1]);}else{dp-=mat_pen(pi[i-1],u);if(i+1<N)dp+=(int64_t)(mat_pen(pi[i-1],pi[i+1]))-mat_pen(u,pi[i+1]);
if(j>0)dp+=(int64_t)(mat_pen(pi[j-1],u))-mat_pen(pi[j-1],pi[j]);dp+=mat_pen(u,pi[j]);}return dp;}bool best_shift_for_pos(int i,double gls_alpha=0.0){int u=pi[i];
int64_t best_dG=0,best_dE=0;__int128 best_dC=0;int best_j=-1;double base_obj=(gls_alpha>0.0)?compute_sa_obj(cur_G_m,cur_E_m,cur_cost,0.0): compute_points(cur_G_m,cur_E_m,cur_cost);
double best_val=base_obj;int lo=max(prop_l[u],max_pred_pos[u]+1);int hi=min(prop_r[u],min_succ_pos[u]-1);for(int j=i+1;j<=hi;++j){if(j-1<prop_l[pi[j]])break;
int64_t dG,dE;__int128 dC;shift_delta(i,j,dG,dE,dC);if(cur_cost+dC<=B){double val=(gls_alpha>0.0)?(compute_sa_obj(cur_G_m+dG,cur_E_m+dE,cur_cost+dC,0.0)-gls_alpha*(double)(shift_pen_delta(i,j))): compute_points(cur_G_m+dG,cur_E_m+dE,cur_cost+dC);
if(val>best_val+1e-13){best_val=val;best_j=j;best_dG=dG;best_dE=dE;best_dC=dC;}}}for(int j=i-1;j>=lo;--j){if(j+1>prop_r[pi[j]])break;int64_t dG,dE;__int128 dC;
shift_delta(i,j,dG,dE,dC);if(cur_cost+dC<=B){double val=(gls_alpha>0.0)?(compute_sa_obj(cur_G_m+dG,cur_E_m+dE,cur_cost+dC,0.0)-gls_alpha*(double)(shift_pen_delta(i,j))): compute_points(cur_G_m+dG,cur_E_m+dE,cur_cost+dC);
if(val>best_val+1e-13){best_val=val;best_j=j;best_dG=dG;best_dE=dE;best_dC=dC;}}}if(best_j!=-1){apply_shift(i,best_j,best_dG,best_dE,best_dC);record_best();
return true;}return false;}void best_shift_polish(int max_passes=2,double gls_alpha=0.0){for(int pass=0;pass<max_passes&&timer.remaining()>0.05;++pass){
bool any=false;for(int i=0;i<N&&timer.remaining()>0.05;++i){if(best_shift_for_pos(i,gls_alpha))any=true;}if(!any)break;}}void block_relocate_polish(int max_L=20,int max_passes=2,double gls_alpha=0.0){
if(N<3)return;for(int pass=0;pass<max_passes&&timer.remaining()>0.05;++pass){bool any=false;for(int i=0;i<N&&timer.remaining()>0.05;++i){double cur_val=(gls_alpha>0.0)? compute_sa_obj(cur_G_m,cur_E_m,cur_cost,0.0): compute_points(cur_G_m,cur_E_m,cur_cost);
int best_L=-1,best_j=-1;int64_t best_dG=0,best_dE=0;__int128 best_dC=0;Bitset512 B_bs;B_bs.clear();int max_shift_r=N,max_shift_l=N;int lim_L=min(max_L,N-i);
for(int L=1;L<=lim_L;++L){int u_end=pi[i+L-1];B_bs.set(u_end);max_shift_r=min(max_shift_r,prop_r[u_end]-(i+L-1));max_shift_l=min(max_shift_l,(i+L-1)-prop_l[u_end]);
if(max_shift_r<=0&&max_shift_l<=0)break;if(max_shift_r>0){int max_p=min(N-1,i+L+min(80,max_shift_r)-1);for(int p=i+L;p<=max_p;++p){int w=pi[p];if(p-L<prop_l[w]||anc_bs[w].intersects(B_bs))break;
int target_j=p-L+1;int64_t dG=0,dE=0;__int128 dC=0;block_shift_delta(i,L,target_j,dG,dE,dC);if(gls_alpha==0.0&&cur_cost+dC>B)continue;double nval=(gls_alpha>0.0)? compute_sa_obj(cur_G_m+dG,cur_E_m+dE,cur_cost+dC,0.0): compute_points(cur_G_m+dG,cur_E_m+dE,cur_cost+dC);
if(nval>cur_val+1e-13){cur_val=nval;best_L=L;best_j=target_j;best_dG=dG;best_dE=dE;best_dC=dC;}}}if(max_shift_l>0){int min_p=max(0,i-min(80,max_shift_l));
for(int p=i-1;p>=min_p;--p){int w=pi[p];if(p+L>prop_r[w]||desc_bs[w].intersects(B_bs))break;int64_t dG=0,dE=0;__int128 dC=0;block_shift_delta(i,L,p,dG,dE,dC);
if(gls_alpha==0.0&&cur_cost+dC>B)continue;double nval=(gls_alpha>0.0)? compute_sa_obj(cur_G_m+dG,cur_E_m+dE,cur_cost+dC,0.0): compute_points(cur_G_m+dG,cur_E_m+dE,cur_cost+dC);
if(nval>cur_val+1e-13){cur_val=nval;best_L=L;best_j=p;best_dG=dG;best_dE=dE;best_dC=dC;}}}}if(best_L!=-1){apply_block_shift(i,best_L,best_j,best_dG,best_dE,best_dC);
record_best();any=true;}}if(!any)break;}}void sop_3opt_polish(int max_passes=2,double gls_alpha=0.0){int max_blk=min((gls_alpha>0.0)?14:24,N/2);if(max_blk<1)return;
for(int pass=0;pass<max_passes&&timer.remaining()>0.08;++pass){bool any=false;for(int i=0;i+2<=N&&timer.remaining()>0.08;++i){double cur_val=(gls_alpha>0.0)?compute_sa_obj(cur_G_m,cur_E_m,cur_cost,0.0): compute_points(cur_G_m,cur_E_m,cur_cost);
int best_m=-1,best_j=-1;int64_t best_dG=0,best_dE=0;__int128 best_dC=0;int max_m=min(N-1,i+max_blk);for(int m=i+1;m<=max_m;++m){int L1=m-i;int max_L2=min(max_blk,N-m);
for(int k=i;k<m;++k){max_L2=min(max_L2,prop_r[pi[k]]-k);}if(max_L2<1)continue;Bitset512 B_bs;B_bs.clear();for(int k=i;k<m;++k)B_bs.set(pi[k]);int uB_first=pi[i],uB_last=pi[m-1];
__int128 O_B=P_O[m]-P_O[i],pin_B=P_pin[m]-P_pin[i];for(int L2=1;L2<=max_L2;++L2){int j=m+L2;int w=pi[j-1];if(j-1-L1<prop_l[w])break;if(anc_bs[w].intersects(B_bs))break;
__int128 O_C=P_O[j]-P_O[m],pin_C=P_pin[j]-P_pin[m];__int128 dC=pin_B*O_C-pin_C*O_B;if(cur_cost+dC>B)continue;int uC_first=pi[m],uC_last=w;int64_t dG=0,dE=0,dPen=0;
if(i>0){dG+=(int64_t)(mat_S(pi[i-1],uC_first))-mat_S(pi[i-1],uB_first);dE+=(int64_t)(mat_R(pi[i-1],uC_first))-mat_R(pi[i-1],uB_first);if(gls_alpha>0.0)dPen+=(int64_t)(mat_pen(pi[i-1],uC_first))-mat_pen(pi[i-1],uB_first);
}dG+=(int64_t)(mat_S(uC_last,uB_first))-mat_S(uB_last,uC_first);dE+=(int64_t)(mat_R(uC_last,uB_first))-mat_R(uB_last,uC_first);if(gls_alpha>0.0)dPen+=(int64_t)(mat_pen(uC_last,uB_first))-mat_pen(uB_last,uC_first);
if(j<N){dG+=(int64_t)(mat_S(uB_last,pi[j]))-mat_S(uC_last,pi[j]);dE+=(int64_t)(mat_R(uB_last,pi[j]))-mat_R(uC_last,pi[j]);if(gls_alpha>0.0)dPen+=(int64_t)(mat_pen(uB_last,pi[j]))-mat_pen(uC_last,pi[j]);
}double nval=(gls_alpha>0.0)?(compute_sa_obj(cur_G_m+dG,cur_E_m+dE,cur_cost+dC,0.0)-gls_alpha*(double)(dPen)): compute_points(cur_G_m+dG,cur_E_m+dE,cur_cost+dC);
if(nval>cur_val+1e-13){cur_val=nval;best_m=m;best_j=j;best_dG=dG;best_dE=dE;best_dC=dC;}}}if(best_m!=-1){int L1=best_m-i;int L2=best_j-best_m;vector<int> tmp(pi.begin()+i,pi.begin()+best_m);
for(int k=0;k<L2;++k)pi[i+k]=pi[best_m+k];for(int k=0;k<L1;++k)pi[i+L2+k]=tmp[k];update_prefix_range(i,best_j-1);cur_G_m+=best_dG;cur_E_m+=best_dE;cur_cost+=best_dC;
for(int k=i;k<best_j;++k)refresh_deg_bounds(pi[k]);record_best();any=true;}}if(!any)break;}}void ejection_chain_2level(double deadline_sec){if(N<6)return;
vector<int> saved_pi;for(int pass=0;pass<2&&timer.elapsed()<deadline_sec;++pass){bool any=false;for(int i=0;i<N&&timer.elapsed()<deadline_sec;++i){int u=pi[i];
double base_pts=compute_points(cur_G_m,cur_E_m,cur_cost);int targets[6];int nt=0;for(int t=0;t<min(3,(int)(top_succ[u].size()));++t){int pv=pos[top_succ[u][t]];
int j=(pv>i)?pv-1:pv;if(j>=0&&j<N&&j!=i)targets[nt++]=j;}for(int t=0;t<min(3,(int)(top_pred[u].size()));++t){int pv=pos[top_pred[u][t]];int j=(pv<i)?pv+1:pv;
if(j>=0&&j<N&&j!=i)targets[nt++]=j;}for(int ti=0;ti<nt;++ti){int j=targets[ti];if(!can_shift(i,j))continue;saved_pi=pi;int64_t sG=cur_G_m,sE=cur_E_m;__int128 sC=cur_cost;
int64_t dG,dE;__int128 dC;shift_delta(i,j,dG,dE,dC);apply_shift(i,j,dG,dE,dC);bool improved=(cur_cost<=B&&compute_points(cur_G_m,cur_E_m,cur_cost)>base_pts+1e-13);
if(!improved){int cand_pos[2]={j-1,j+1};for(int cp:cand_pos){if(cp>=0&&cp<N&&best_shift_for_pos(cp)){if(cur_cost<=B&&compute_points(cur_G_m,cur_E_m,cur_cost)>base_pts+1e-13){
improved=true;break;}}}}if(improved){record_best();any=true;break;}else{pi=std::move(saved_pi);rebuild_aux();cur_G_m=sG;cur_E_m=sE;cur_cost=sC;}}}if(!any)break;
}}bool exact_scattered_slot_dp(const vector<int>& slots){int K=(int)(slots.size());if(K<2||K>18)return false;for(int a=0;a+1<K;++a){if(slots[a+1]-slots[a]<2)return false;
}int sub[18];for(int a=0;a<K;++a)sub[a]=pi[slots[a]];vector<uint8_t> is_slot(N,0);for(int a=0;a<K;++a)is_slot[slots[a]]=1;__int128 fixed_O_before[18];
__int128 fixed_pin_after[18];__int128 acc_O=0;for(int p=0,a=0;p<N;++p){if(is_slot[p]){fixed_O_before[a++]=acc_O;}else{acc_O+=O[pi[p]];}}__int128 acc_pin=0;
for(int p=N-1,a=K-1;p>=0;--p){if(is_slot[p]){fixed_pin_after[a--]=acc_pin;}else{acc_pin+=pin[pi[p]];}}uint32_t prereq[18]={0},postreq[18]={0};for(int a=0;a<K;++a){
for(int b=0;b<K;++b){if(a!=b&&desc_bs[sub[a]].test(sub[b])){prereq[b]|=(1U<<a);postreq[a]|=(1U<<b);}}}uint32_t slot_ok[18]={0};for(int i=0;i<K;++i){int u=sub[i];
int min_p=prop_l[u],max_p=prop_r[u];for(int p=0;p<N;++p){if(is_slot[p])continue;int w=pi[p];if(desc_bs[w].test(u))min_p=max(min_p,p+1);if(desc_bs[u].test(w))max_p=min(max_p,p-1);
}int c_anc=__builtin_popcount(prereq[i]);int c_desc=__builtin_popcount(postreq[i]);int lo_s=c_anc,hi_s=K-1-c_desc;for(int a=lo_s;a<=hi_s;++a){if(slots[a]>=min_p&&slots[a]<=max_p)slot_ok[i]|=(1U<<a);
}if(slot_ok[i]==0)return false;}uint32_t avail_at_step[18]={0};uint32_t must_placed_before[18]={0};for(int s=0;s<K;++s){for(int i=0;i<K;++i){if(slot_ok[i]&(1U<<s))avail_at_step[s]|=(1U<<i);
if((slot_ok[i]>>(s+1))==0)must_placed_before[s]|=(1U<<i);}if(avail_at_step[s]==0)return false;}const int FULL=(1<<K)-1;scat_Omask.assign(1<<K,0);for(int m=1;m<=FULL;++m){
int lsb=m&-m;int idx=__builtin_ctz(lsb);scat_Omask[m]=scat_Omask[m^lsb]+O[sub[idx]];}double wG=(U_val>0.0)?(0.001/max(1e-6,(double)(Q_sum_m+cur_G_m)*0.001)):0.0;
double wE=0.002*0.001;double wC=1.0/(double)(B);scat_dp.assign(1<<K,-1e30);scat_par.assign(1<<K,-1);scat_dp[0]=0.0;for(int m=0;m<FULL;++m){double cur_v=scat_dp[m];
if(cur_v<-1e25)continue;int step=__builtin_popcount((unsigned)(m));if(step>0&&((uint32_t)(m)&must_placed_before[step-1])!=must_placed_before[step-1]){
continue;}int p=slots[step];int prev_u=(p>0)?pi[p-1]:-1;int next_u=(p+1<N)?pi[p+1]:-1;__int128 ctx=L0+fixed_O_before[step]+scat_Omask[m];uint32_t cand=avail_at_step[step]&~(uint32_t)(m);
while(cand){int nxt=__builtin_ctz(cand);cand&=(cand-1);if(((uint32_t)(m)&prereq[nxt])!=prereq[nxt])continue;int u=sub[nxt];__int128 c=(__int128)(pin[u])*ctx +(__int128)(pout[u])*O[u] +(__int128)(O[u])*fixed_pin_after[step];
double g=0.0,e=0.0;if(prev_u>=0){g+=(double)(mat_S(prev_u,u));e+=(double)(mat_R(prev_u,u));}if(next_u>=0){g+=(double)(mat_S(u,next_u));e+=(double)(mat_R(u,next_u));
}double val=cur_v+wG*g-wE*e-wC*(double)(c);int nm=m|(1<<nxt);if(val>scat_dp[nm]){scat_dp[nm]=val;scat_par[nm]=(int8_t)(nxt);}}}if(scat_dp[FULL]<-1e25)return false;
int assign_u[18];int m=FULL;for(int s=K-1;s>=0;--s){int idx=scat_par[m];assign_u[s]=sub[idx];m^=(1<<idx);}bool same=true;for(int s=0;s<K;++s){if(pi[slots[s]]!=assign_u[s]){
same=false;break;}}if(same)return false;vector<int> saved=pi;double old_pts=compute_points(cur_G_m,cur_E_m,cur_cost);for(int s=0;s<K;++s)pi[slots[s]]=assign_u[s];
rebuild_aux();double new_pts=compute_points(cur_G_m,cur_E_m,cur_cost);if(cur_cost<=B&&new_pts>old_pts+1e-13){record_best();return true;}pi=std::move(saved);
rebuild_aux();return false;}void scattered_slot_dp_phase(double deadline_sec){if(N<6)return;int K=min(16,(N+1)/2);if(K<3)return;vector<int> slots;slots.reserve(K);
for(int round=0;round<48&&timer.elapsed()<deadline_sec;++round){slots.clear();int band_w=min(N,rng.next_int(50,80));int band_l=(N>band_w)?rng.next_int(0,N-band_w):0;
int band_r=band_l+band_w-1;vector<uint8_t> blocked(N,0);if(round % 3==0){vector<pair<double,int>> cand;cand.reserve(band_w);for(int p=band_l;p<=band_r;++p){
double g=0.0;if(p>0)g+=mat_S(pi[p-1],pi[p])-0.2*mat_R(pi[p-1],pi[p]);if(p+1<N)g+=mat_S(pi[p],pi[p+1])-0.2*mat_R(pi[p],pi[p+1]);cand.push_back({g+50.0*rng.next_double(),p});
}sort(cand.begin(),cand.end());for(const auto& pr:cand){int p=pr.second;if(!blocked[p]){slots.push_back(p);blocked[p]=1;if(p>0)blocked[p-1]=1;if(p+1<N)blocked[p+1]=1;
if((int)(slots.size())==K)break;}}}else{int tries=0;while((int)(slots.size())<K&&tries<256){tries++;int p=rng.next_int(band_l,band_r);if(!blocked[p]){
slots.push_back(p);blocked[p]=1;if(p>0)blocked[p-1]=1;if(p+1<N)blocked[p+1]=1;}}}if((int)(slots.size())>=3){sort(slots.begin(),slots.end());exact_scattered_slot_dp(slots);
}}}void scatter_lns(int K_rem){if(N<10||K_rem<2)return;K_rem=min(K_rem,N/3);vector<uint8_t> removed(N,0);vector<int> rem_nodes;rem_nodes.reserve(K_rem);
while((int)(rem_nodes.size())<K_rem){int u=pi[rng.next_int(0,N-1)];if(!removed[u]){removed[u]=1;rem_nodes.push_back(u);}}vector<int> rem_ordered;rem_ordered.reserve(K_rem);
for(int u:topo_order){if(removed[u])rem_ordered.push_back(u);}vector<int> base;base.reserve(N);for(int u:pi){if(!removed[u])base.push_back(u);}double wG=(U_val>0.0)?(0.001/max(1e-6,(double)(Q_sum_m+cur_G_m)*0.001)):0.0;
double wE=0.002*0.001;double wC=1.0/(double)(B);for(int u:rem_ordered){int sz=(int)(base.size());int min_p=prop_l[u],max_p=min(sz,prop_r[u]);for(int k=0;k<sz;++k){
int w=base[k];if(edge_uv(w,u))min_p=max(min_p,k+1);if(edge_uv(u,w))max_p=min(max_p,k);}vector<__int128> prefO(sz+1,0),prefPin(sz+1,0);for(int k=0;k<sz;++k){
prefO[k+1]=prefO[k]+O[base[k]];prefPin[k+1]=prefPin[k]+pin[base[k]];}int earliest_p=sz;while(earliest_p>min_p&&earliest_p<=prop_r[base[earliest_p-1]])earliest_p--;
int low_p=max(min_p,earliest_p);int best_p=-1;double best_sc=-1e30;for(int p=low_p;p<=max_p;++p){if(p>0&&prop_l[base[p-1]]>p-1)continue;double dG=0.0,dE=0.0;
if(p>0){dG+=mat_S(base[p-1],u);dE+=mat_R(base[p-1],u);}if(p<sz){dG+=mat_S(u,base[p]);dE+=mat_R(u,base[p]);}if(p>0&&p<sz){dG-=mat_S(base[p-1],base[p]);
dE-=mat_R(base[p-1],base[p]);}__int128 ctx=L0+prefO[p];__int128 dC=(__int128)(pin[u])*ctx+(__int128)(pout[u])*O[u] +(__int128)(O[u])*(prefPin[sz]-prefPin[p]);
double sc=wG*dG-wE*dE-wC*(double)(dC);if(sc>best_sc){best_sc=sc;best_p=p;}}if(best_p==-1)return;base.insert(base.begin()+best_p,u);}for(int k=0;k<N;++k){
if(k<prop_l[base[k]]||k>prop_r[base[k]])return;}__int128 nc=0;int64_t ng=0,ne=0;full_eval(base,nc,ng,ne);if(nc<=B){double old_pts=compute_points(cur_G_m,cur_E_m,cur_cost);
double new_pts=compute_points(ng,ne,nc);if(new_pts>old_pts+1e-13){pi=std::move(base);rebuild_aux();record_best();}}}bool regret2_ruin_recreate(int K_rem,int mode){
if(N<12||K_rem<4)return false;K_rem=min(K_rem,N/3);if(K_rem<4)return false;vector<uint8_t> removed(N,0);vector<int> rem_nodes;rem_nodes.reserve(K_rem);
double wG=(U_val>0.0)?(0.001/max(1e-6,(double)(Q_sum_m+cur_G_m)*0.001)):0.0;double wE=0.002*0.001;double wC=1.0/(double)(B);auto node_badness=[&](int p)-> double{
int u=pi[p];double b=0.0;if(p>0){int pr=pi[p-1];b-=wG*mat_S(pr,u)-wE*mat_R(pr,u);if(pin[u]*O[pr]>pin[pr]*O[u]){b+=wC*(double)((__int128)(pin[u])*O[pr]-(__int128)(pin[pr])*O[u]);
}}if(p+1<N){int nx=pi[p+1];b-=wG*mat_S(u,nx)-wE*mat_R(u,nx);if(pin[nx]*O[u]>pin[u]*O[nx]){b+=wC*(double)((__int128)(pin[nx])*O[u]-(__int128)(pin[u])*O[nx]);
}}return b;};if(mode==1&&N>=20){int blk=max(3,K_rem/2);vector<pair<double,int>> cands;cands.reserve(N);for(int p=0;p<N;++p)cands.push_back({node_badness(p)*(0.6+0.8*rng.next_double()),p});
sort(cands.rbegin(),cands.rend());int blocks_taken=0;for(const auto& pr:cands){int c=pr.second;int l=max(0,c-blk/2),r=min(N-1,l+blk-1);l=max(0,r-blk+1);
bool overlap=false;for(int k=l;k<=r;++k)if(removed[pi[k]]){overlap=true;break;}if(overlap)continue;for(int k=l;k<=r&&(int)(rem_nodes.size())<K_rem;++k){
removed[pi[k]]=1;rem_nodes.push_back(pi[k]);}if(++blocks_taken>=2||(int)(rem_nodes.size())>=K_rem)break;}}else{vector<pair<double,int>> cands;cands.reserve(N);
for(int p=0;p<N;++p)cands.push_back({node_badness(p)+0.002*rng.next_double(),pi[p]});sort(cands.rbegin(),cands.rend());for(int i=0;i<min(K_rem,N);++i){
int u=cands[i].second;if(!removed[u]){removed[u]=1;rem_nodes.push_back(u);}}}if((int)(rem_nodes.size())<4)return false;vector<int> base;base.reserve(N);
for(int u:pi)if(!removed[u])base.push_back(u);vector<int> rem=std::move(rem_nodes);int K_tot=(int)(rem.size());vector<__int128> prefO,prefPin;for(int step=0;step<K_tot;++step){
int sz=(int)(base.size());int rem_left=K_tot-1-step;prefO.assign(sz+1,0);prefPin.assign(sz+1,0);for(int k=0;k<sz;++k){prefO[k+1]=prefO[k]+O[base[k]];prefPin[k+1]=prefPin[k]+pin[base[k]];
}int earliest_p=sz;while(earliest_p>0&&earliest_p<=prop_r[base[earliest_p-1]])earliest_p--;int chosen_idx=-1,chosen_pos=-1;double best_regret=-1e30;for(int ri=0;ri<(int)(rem.size());++ri){
int u=rem[ri];int min_p=max(0,prop_l[u]-rem_left);int max_p=min(sz,prop_r[u]);for(int k=0;k<sz;++k){int w=base[k];if(anc_bs[u].test(w))min_p=max(min_p,k+1);
if(desc_bs[u].test(w))max_p=min(max_p,k);}int low_p=max(min_p,earliest_p);double best1=-1e30,best2=-1e30;int best_p=-1;for(int p=low_p;p<=max_p;++p){double dG=0.0,dE=0.0;
if(p>0){dG+=mat_S(base[p-1],u);dE+=mat_R(base[p-1],u);}if(p<sz){dG+=mat_S(u,base[p]);dE+=mat_R(u,base[p]);}if(p>0&&p<sz){dG-=mat_S(base[p-1],base[p]);
dE-=mat_R(base[p-1],base[p]);}__int128 ctx=L0+prefO[p];__int128 dC=(__int128)(pin[u])*ctx+(__int128)(pout[u])*O[u] +(__int128)(O[u])*(prefPin[sz]-prefPin[p]);
double sc=wG*dG-wE*dE-wC*(double)(dC);if(sc>best1){best2=best1;best1=sc;best_p=p;}else if(sc>best2){best2=sc;}}if(best_p==-1)return false;double reg=(best2>-1e25)?(best1-best2):1e18;
if(reg>best_regret){best_regret=reg;chosen_idx=ri;chosen_pos=best_p;}}if(chosen_idx==-1)return false;int chosen_u=rem[chosen_idx];base.insert(base.begin()+chosen_pos,chosen_u);
rem.erase(rem.begin()+chosen_idx);}for(int k=0;k<N;++k){if(k<prop_l[base[k]]||k>prop_r[base[k]])return false;}__int128 nc=0;int64_t ng=0,ne=0;full_eval(base,nc,ng,ne);
if(nc<=B){double old_pts=compute_points(cur_G_m,cur_E_m,cur_cost);double new_pts=compute_points(ng,ne,nc);if(new_pts>old_pts+1e-13){pi=std::move(base);
rebuild_aux();record_best();return true;}}return false;}void penalize_top_edges(int cnt=3){if(N<3)return;double wG=(U_val>0.0)?(0.001/max(1e-6,(double)(Q_sum_m+cur_G_m)*0.001)):0.0;
double wE=0.002*0.001;vector<pair<double,int>> cands;cands.reserve(N-1);for(int k=0;k+1<N;++k){int u=pi[k],v=pi[k+1];double edge_loss=-(wG*mat_S(u,v)-wE*mat_R(u,v));
double wspt_inv=0.0;if(pin[v]*O[u]>pin[u]*O[v]){wspt_inv=(double)((__int128)(pin[v])*O[u]-(__int128)(pin[u])*O[v])/(double)(B);}double util=(max(0.0,edge_loss+0.001)+wspt_inv)/(1.0+(double)(mat_pen(u,v)));
cands.push_back({util,k});}sort(cands.rbegin(),cands.rend());for(int i=0;i<min(cnt,(int)(cands.size()));++i){int k=cands[i].second;int idx=pi[k]*N+pi[k+1];
if(pen[idx]<250)pen[idx]++;}}void gls_polish_phase(double deadline_sec,double gls_alpha){if(N<6)return;for(int r=0;r<10&&timer.elapsed()<deadline_sec;++r){
double prev_best=best_points;penalize_top_edges(2);best_shift_polish(1,gls_alpha);if(timer.elapsed()<deadline_sec)block_relocate_polish(16,1,gls_alpha);
if(timer.elapsed()<deadline_sec)sop_3opt_polish(1,gls_alpha);if(timer.elapsed()<deadline_sec)best_shift_polish(1,0.0);if(timer.elapsed()<deadline_sec)sop_3opt_polish(1,0.0);
if(best_points>prev_best+1e-13){pi=best_pi;rebuild_aux();}}}void repair_budget(double max_sec){double deadline=timer.elapsed()+max_sec;while(cur_cost>B&&timer.elapsed()<deadline){
bool moved=false;for(int k=0;k+1<N;++k){if(!can_adj_swap(k))continue;int64_t dG_m,dE_m;__int128 dCost;adj_swap_delta(k,dG_m,dE_m,dCost);if(dCost<0){apply_adj_swap(k,dG_m,dE_m,dCost);
moved=true;if(cur_cost<=B)return;}}if(!moved&&N>=2){int i=rng.next_int(0,N-1),j=rng.next_int(0,N-1);if(can_shift(i,j)){int64_t dG_m,dE_m;__int128 dCost;
shift_delta(i,j,dG_m,dE_m,dCost);if(dCost<=0||rng.next_double()<0.05)apply_shift(i,j,dG_m,dE_m,dCost);}}}}bool exact_window_dp(int L,int K){if(K<2||K>12||L<0||L+K>N)return false;
int sub[12];for(int i=0;i<K;++i)sub[i]=pi[L+i];int prereq[12]={0};for(int a=0;a<K;++a){for(int b=0;b<K;++b){if(a!=b&&edge_uv(sub[a],sub[b]))prereq[b]|=(1<<a);
}}__int128 T_L=L0+P_O[L];const int FULL=(1<<K)-1;static __int128 O_mask[4096];O_mask[0]=0;for(int m=1;m<=FULL;++m){int lsb=m&-m;O_mask[m]=O_mask[m^lsb]+O[sub[__builtin_ctz(lsb)]];
}double wG=(U_val>0.0)?(0.001/max(1e-6,(double)(Q_sum_m+cur_G_m)*0.001)):0.0;double wE=0.002*0.001;double wC=1.0/(double)(B);static double dp[4096][12];
static int8_t par[4096][12];for(int m=0;m<=FULL;++m){for(int last=0;last<K;++last){dp[m][last]=-1e30;par[m][last]=-1;}}int prev_out=(L>0)?pi[L-1]:-1;int next_out=(L+K<N)?pi[L+K]:-1;
for(int a=0;a<K;++a){if(prereq[a]!=0)continue;int u=sub[a];if(L<prop_l[u]||L>prop_r[u])continue;__int128 c=(__int128)(pin[u])*T_L+(__int128)(pout[u])*O[u];
double g=(prev_out>=0)?(double)(mat_S(prev_out,u)):0.0;double e=(prev_out>=0)?(double)(mat_R(prev_out,u)):0.0;dp[1<<a][a]=wG*g-wE*e-wC*(double)(c);}for(int m=1;m<FULL;++m){
int step=__builtin_popcount((unsigned)(m));int pos_k=L+step;__int128 ctx=T_L+O_mask[m];for(int last=0;last<K;++last){if(!(m&(1<<last)))continue;double cur_v=dp[m][last];
if(cur_v<-1e25)continue;int u_last=sub[last];for(int nxt=0;nxt<K;++nxt){if(m&(1<<nxt))continue;if((m&prereq[nxt])!=prereq[nxt])continue;int u_nxt=sub[nxt];
if(pos_k<prop_l[u_nxt]||pos_k>prop_r[u_nxt])continue;__int128 c=(__int128)(pin[u_nxt])*ctx+(__int128)(pout[u_nxt])*O[u_nxt];double g=(double)(mat_S(u_last,u_nxt));
double e=(double)(mat_R(u_last,u_nxt));int nm=m|(1<<nxt);if(nm==FULL&&next_out>=0){g+=(double)(mat_S(u_nxt,next_out));e+=(double)(mat_R(u_nxt,next_out));
}double val=cur_v+wG*g-wE*e-wC*(double)(c);if(val>dp[nm][nxt]){dp[nm][nxt]=val;par[nm][nxt]=(int8_t)(last);}}}}int best_last=-1;double best_val=-1e30;
for(int last=0;last<K;++last){if(dp[FULL][last]>best_val){best_val=dp[FULL][last];best_last=last;}}if(best_last==-1)return false;int order_idx[12];int m=FULL,cur=best_last;
for(int s=K-1;s>=0;--s){order_idx[s]=sub[cur];int p=par[m][cur];m^=(1<<cur);cur=p;}bool same=true;for(int s=0;s<K;++s){if(pi[L+s]!=order_idx[s]){same=false;
break;}}if(same)return false;vector<int> saved=pi;double old_pts=compute_points(cur_G_m,cur_E_m,cur_cost);for(int s=0;s<K;++s)pi[L+s]=order_idx[s];rebuild_aux();
double new_pts=compute_points(cur_G_m,cur_E_m,cur_cost);if(cur_cost<=B&&new_pts>old_pts+1e-13){record_best();return true;}pi=std::move(saved);rebuild_aux();
return false;}bool solve_exact_small(double c_mult=1.0){if(N<2||N>18)return false;uint32_t prereq[18]={0};for(int a=0;a<N;++a){for(int b=0;b<N;++b){if(a!=b&&edge_uv(a,b))prereq[b]|=(1U<<a);
}}const uint32_t FULL=(1U<<N)-1U;vector<__int128> O_mask(FULL+1ULL,0);for(uint32_t m=1;m<=FULL;++m){uint32_t lsb=m&(~m+1U);O_mask[m]=O_mask[m^lsb]+O[__builtin_ctz(lsb)];
}double wG=(U_val>0.0)?(0.001/max(1e-6,(double)(Q_sum_m+cur_G_m)*0.001)):0.0;double wE=0.002*0.001;double wC=c_mult/(double)(B);size_t tot=(size_t)(FULL+1U)*N;
vector<double> dp(tot,-1e30);vector<int8_t> par(tot,-1);for(int a=0;a<N;++a){if(prereq[a]!=0)continue;if(0<prop_l[a]||0>prop_r[a])continue;__int128 c=(__int128)(pin[a])*L0+(__int128)(pout[a])*O[a];
dp[(size_t)(1U<<a)*N+a]=-wC*(double)(c);}for(uint32_t m=1;m<FULL;++m){int pos_k=__builtin_popcount(m);__int128 ctx=L0+O_mask[m];size_t base=(size_t)(m)*N;
for(int last=0;last<N;++last){if(!(m&(1U<<last)))continue;double cur_v=dp[base+last];if(cur_v<-1e25)continue;for(int nxt=0;nxt<N;++nxt){if(m&(1U<<nxt))continue;
if((m&prereq[nxt])!=prereq[nxt])continue;if(pos_k<prop_l[nxt]||pos_k>prop_r[nxt])continue;__int128 c=(__int128)(pin[nxt])*ctx+(__int128)(pout[nxt])*O[nxt];
double g=(double)(mat_S(last,nxt));double e=(double)(mat_R(last,nxt));double val=cur_v+wG*g-wE*e-wC*(double)(c);uint32_t nm=m|(1U<<nxt);size_t nidx=(size_t)(nm)*N+nxt;
if(val>dp[nidx]){dp[nidx]=val;par[nidx]=(int8_t)(last);}}}}int best_last=-1;double best_val=-1e30;size_t full_base=(size_t)(FULL)*N;for(int last=0;last<N;++last){
if(dp[full_base+last]>best_val){best_val=dp[full_base+last];best_last=last;}}if(best_last==-1)return false;vector<int> cand(N);uint32_t m=FULL;int cur=best_last;
for(int s=N-1;s>=0;--s){cand[s]=cur;int p=par[(size_t)(m)*N+cur];m^=(1U<<cur);cur=p;}__int128 nc=0;int64_t ng=0,ne=0;full_eval(cand,nc,ng,ne);if(nc<=B){
double npts=compute_points(ng,ne,nc);if(!has_feasible||npts>best_points+1e-13){pi=std::move(cand);rebuild_aux();record_best();return true;}}return false;
}bool beam_window_dp(int L,int K,int beam_w){if(K<2||K>18||L<0||L+K>N)return false;int sub[18];for(int i=0;i<K;++i)sub[i]=pi[L+i];uint32_t prereq[18]={
0};for(int a=0;a<K;++a){for(int b=0;b<K;++b){if(a!=b&&edge_uv(sub[a],sub[b]))prereq[b]|=(1U<<a);}}__int128 T_L=L0+P_O[L];double wG=(U_val>0.0)?(0.001/max(1e-6,(double)(Q_sum_m+cur_G_m)*0.001)):0.0;
double wE=0.002*0.001;double wC=1.0/(double)(B);int prev_out=(L>0)?pi[L-1]:-1;int next_out=(L+K<N)?pi[L+K]:-1;struct BState{uint32_t mask;int8_t last;
double val;__int128 O_sum;int parent;};vector<vector<BState>> layers(K);for(int a=0;a<K;++a){if(prereq[a]!=0)continue;int u=sub[a];if(L<prop_l[u]||L>prop_r[u])continue;
__int128 c=(__int128)(pin[u])*T_L+(__int128)(pout[u])*O[u];double g=(prev_out>=0)?(double)(mat_S(prev_out,u)):0.0;double e=(prev_out>=0)?(double)(mat_R(prev_out,u)):0.0;
layers[0].push_back({1U<<a,(int8_t)(a),wG*g-wE*e-wC*(double)(c),O[u],-1});}if(layers[0].empty())return false;uint32_t FULL=(1U<<K)-1U;for(int step=1;step<K;++step){
int pos_k=L+step;const auto& cur_l=layers[step-1];auto& nxt_l=layers[step];nxt_l.reserve(min(beam_w*K,2048));for(int p_idx=0;p_idx<(int)(cur_l.size());++p_idx){
const auto& st=cur_l[p_idx];int u_last=sub[st.last];__int128 ctx=T_L+st.O_sum;for(int nxt=0;nxt<K;++nxt){if(st.mask&(1U<<nxt))continue;if((st.mask&prereq[nxt])!=prereq[nxt])continue;
int u_nxt=sub[nxt];if(pos_k<prop_l[u_nxt]||pos_k>prop_r[u_nxt])continue;__int128 c=(__int128)(pin[u_nxt])*ctx+(__int128)(pout[u_nxt])*O[u_nxt];double g=(double)(mat_S(u_last,u_nxt));
double e=(double)(mat_R(u_last,u_nxt));uint32_t nm=st.mask|(1U<<nxt);if(nm==FULL&&next_out>=0){g+=(double)(mat_S(u_nxt,next_out));e+=(double)(mat_R(u_nxt,next_out));
}nxt_l.push_back({nm,(int8_t)(nxt),st.val+wG*g-wE*e-wC*(double)(c),st.O_sum+O[u_nxt],p_idx});}}if(nxt_l.empty())return false;sort(nxt_l.begin(),nxt_l.end(),[](const BState& a,const BState& b){if(a.mask!=b.mask)return a.mask<b.mask;if(a.last!=b.last)return a.last<b.last;return a.val>b.val;});
int w_idx=0;for(int r_idx=0;r_idx<(int)(nxt_l.size());++r_idx){if(w_idx==0||nxt_l[r_idx].mask!=nxt_l[w_idx-1].mask||nxt_l[r_idx].last!=nxt_l[w_idx-1].last){
nxt_l[w_idx++]=nxt_l[r_idx];}}nxt_l.resize(w_idx);if((int)(nxt_l.size())>beam_w){nth_element(nxt_l.begin(),nxt_l.begin()+beam_w,nxt_l.end(),[](const BState& a,const BState& b){return a.val>b.val;});
nxt_l.resize(beam_w);}}int best_idx=0;for(int i=1;i<(int)(layers[K-1].size());++i){if(layers[K-1][i].val>layers[K-1][best_idx].val)best_idx=i;}int order_idx[18];
int cur=best_idx;for(int s=K-1;s>=0;--s){order_idx[s]=sub[layers[s][cur].last];cur=layers[s][cur].parent;}bool same=true;for(int s=0;s<K;++s){if(pi[L+s]!=order_idx[s]){
same=false;break;}}if(same)return false;vector<int> saved=pi;double old_pts=compute_points(cur_G_m,cur_E_m,cur_cost);for(int s=0;s<K;++s)pi[L+s]=order_idx[s];
rebuild_aux();double new_pts=compute_points(cur_G_m,cur_E_m,cur_cost);if(cur_cost<=B&&new_pts>old_pts+1e-13){record_best();return true;}pi=std::move(saved);
rebuild_aux();return false;}void local_polish(int max_passes=4){for(int pass=0;pass<max_passes&&timer.remaining()>0.04;++pass){bool improved=false;for(int k=0;k+1<N;++k){
if(!can_adj_swap(k))continue;int64_t dG_m,dE_m;__int128 dCost;adj_swap_delta(k,dG_m,dE_m,dCost);if(cur_cost+dCost>B)continue;double new_pts=compute_points(cur_G_m+dG_m,cur_E_m+dE_m,cur_cost+dCost);
double old_pts=compute_points(cur_G_m,cur_E_m,cur_cost);if(new_pts>old_pts+1e-13){apply_adj_swap(k,dG_m,dE_m,dCost);improved=true;}}if(!improved)break;
}record_best();}void lns_window(int L,int R_idx){int len=R_idx-L+1;if(len<3)return;vector<int> sub(pi.begin()+L,pi.begin()+R_idx+1);vector<int> indeg(len,0);
for(int a=0;a<len;++a){for(int b=0;b<len;++b){if(a!=b&&edge_uv(sub[a],sub[b]))indeg[b]++;}}vector<uint8_t> used(len,0);vector<int> rebuilt;rebuilt.reserve(len);
int prev_u=(L>0)?pi[L-1]:-1;int next_u=(R_idx+1<N)?pi[R_idx+1]:-1;double wG=(U_val>0.0)?(0.001/max(1e-6,(double)(Q_sum_m+cur_G_m)*0.001)):0.0;double wE=0.002*0.001;
double wC=1.0/(double)(B);__int128 ctx=L0+P_O[L];for(int step=0;step<len;++step){int pos_k=L+step;int best_idx=-1;double best_sc=-1e30;bool urgent=false;
for(int a=0;a<len;++a){if(!used[a]&&indeg[a]==0&&pos_k>=prop_l[sub[a]]&&pos_k<=prop_r[sub[a]] &&prop_r[sub[a]]==pos_k){best_idx=a;urgent=true;break;}}
if(!urgent){for(int a=0;a<len;++a){if(used[a]||indeg[a]>0)continue;int u=sub[a];if(pos_k<prop_l[u]||pos_k>prop_r[u])continue;double sc=0.0;if(prev_u>=0)sc+=wG*mat_S(prev_u,u)-wE*mat_R(prev_u,u);
if(step==len-1&&next_u>=0)sc+=wG*mat_S(u,next_u)-wE*mat_R(u,next_u);__int128 c=(__int128)(pin[u])*ctx+(__int128)(pout[u])*O[u];sc-=wC*(double)(c);sc+=0.0002*rng.next_double();
if(sc>best_sc){best_sc=sc;best_idx=a;}}}if(best_idx==-1)return;int chosen=sub[best_idx];used[best_idx]=1;rebuilt.push_back(chosen);prev_u=chosen;ctx+=O[chosen];
for(int b=0;b<len;++b){if(!used[b]&&edge_uv(chosen,sub[b]))indeg[b]--;}}vector<int> saved=pi;for(int s=0;s<len;++s)pi[L+s]=rebuilt[s];rebuild_aux();if(cur_cost>B){
pi=std::move(saved);rebuild_aux();}else{record_best();}}double calibrate_local_temp(double pen_lambda){vector<double> deltas;deltas.reserve(160);double base_obj=compute_sa_obj(cur_G_m,cur_E_m,cur_cost,pen_lambda);
for(int t=0;t<160;++t){if(t&1){int k=rng.next_int(0,N-2);if(can_adj_swap(k)){int64_t dG_m,dE_m;__int128 dCost;adj_swap_delta(k,dG_m,dE_m,dCost);double nobj=compute_sa_obj(cur_G_m+dG_m,cur_E_m+dE_m,cur_cost+dCost,pen_lambda);
double d=abs(nobj-base_obj);if(d>1e-12)deltas.push_back(d);}}else{int i=rng.next_int(0,N-1);int lo=max(prop_l[pi[i]],i-20);int hi=min(prop_r[pi[i]],i+20);
if(lo<hi){int j=rng.next_int(lo,hi);if(can_shift(i,j)){int64_t dG_m,dE_m;__int128 dCost;shift_delta(i,j,dG_m,dE_m,dCost);double nobj=compute_sa_obj(cur_G_m+dG_m,cur_E_m+dE_m,cur_cost+dCost,pen_lambda);
double d=abs(nobj-base_obj);if(d>1e-12)deltas.push_back(d);}}}}if(deltas.empty())return 0.005;nth_element(deltas.begin(),deltas.begin()+deltas.size()/2,deltas.end());
double med=deltas[deltas.size()/2];return clamp(med*2.5,2e-4,0.025);}public:SolverV5Beam():timer(4.05),rng(202612170930ULL){}void read_input(){N=FastIO::read_int();
if(N<=0)return;L0=FastIO::read_ll();B=FastIO::read_ll();Q_m.resize(N);O.resize(N);pin.resize(N);pout.resize(N);Q_sum_m=0;for(int i=0;i<N;++i){Q_m[i]=FastIO::read_milli();
O[i]=FastIO::read_ll();pin[i]=FastIO::read_ll();pout[i]=FastIO::read_ll();Q_sum_m+=Q_m[i];}U_val=(double)(Q_sum_m)*0.001+100.0*(N-1);S_m.resize(N*N);R_m.resize(N*N);
for(int i=0;i<N*N;++i)S_m[i]=FastIO::read_milli();for(int i=0;i<N*N;++i)R_m[i]=FastIO::read_milli();M=FastIO::read_int();adj.assign(N,{});rev_adj.assign(N,{});
has_edge.assign(N*N,0);for(int e=0;e<M;++e){int u=FastIO::read_int()-1;int v=FastIO::read_int()-1;adj[u].push_back(v);rev_adj[v].push_back(u);has_edge[u*N+v]=1;
}orig_l.resize(N);orig_r.resize(N);for(int i=0;i<N;++i){orig_l[i]=FastIO::read_int()-1;orig_r[i]=FastIO::read_int()-1;}pi.resize(N);pos.resize(N);min_succ_pos.resize(N);
max_pred_pos.resize(N);P_O.assign(N+1,0);P_pin.assign(N+1,0);pen.assign(N*N,0);}void solve(){read_input();if(N<=0)return;if(N==1){cout << "1\n";return;
}propagate_constraints();build_top_partners();struct Config{double wspt,col,risk,edf,noise;};Config cfgs[]={{10.0,0.0,0.0,1.0,0.0},{1.0,1.0,0.2,2.0,0.0}
,{0.0,2.0,1.0,1.5,0.0},{0.0,0.0,0.0,10.0,0.01},{5.0,1.5,0.5,1.5,0.5},{2.0,2.5,1.5,1.0,1.0},};vector<int> cand;for(int s=0;s<6&&timer.elapsed()<0.05;++s){
const auto& cfg=cfgs[s];if(build_initial(cfg.wspt,cfg.col,cfg.risk,cfg.edf,cfg.noise,cand)){pi=std::move(cand);rebuild_aux();if(cur_cost>B)repair_budget(0.03);
if(cur_cost<=B){local_polish(2);if(N>18&&(N<=120||W_act<=24)&&s<3&&timer.elapsed()<0.07)best_shift_polish(1);}}}if(N>18&&(N<=120||W_act<=24)){run_frontier_beam_search(0.32,false);
run_frontier_beam_search(0.86,true);}else{run_frontier_beam_search(0.48,false);}if(!has_feasible){for(int s=0;s<12&&!has_feasible;++s){const auto& cfg=cfgs[s % 6];
if(build_initial(cfg.wspt,cfg.col,cfg.risk,cfg.edf,cfg.noise+1.5,cand)){pi=std::move(cand);rebuild_aux();if(cur_cost>B)repair_budget(0.05);if(cur_cost<=B)local_polish(2);
}}}if(!has_feasible){pi=topo_order;rebuild_aux();repair_budget(0.4);record_best();if(!has_feasible){best_pi=pi;has_feasible=true;}}pi=best_pi;rebuild_aux();
if(N<=18){solve_exact_small(1.0);solve_exact_small(1.0);}double sa_start=timer.elapsed();double sa_end=(N<=18)?min(0.55,sa_start+0.15):3.16;double pen_lambda=10.0;
double T_start=calibrate_local_temp(pen_lambda);double gls_alpha=clamp(T_start*0.25,1e-4,2e-3);double T_end=1e-6;double T=T_start;double cur_obj=compute_sa_obj(cur_G_m,cur_E_m,cur_cost,pen_lambda);
uint64_t iter=0,last_lns=0;int span_shift=max(45,N/2);while(true){if((iter&511ULL)==0){double el=timer.elapsed();if(el>=sa_end)break;double progress=min(1.0,max(0.0,(el-sa_start)/max(0.1,sa_end-sa_start)));
T=T_start*pow(T_end/T_start,progress);double rho_max=(has_feasible&&(double)(best_cost)>0.96*(double)(B))?190.0:990.0;pen_lambda=10.0+rho_max*progress*progress;
cur_obj=compute_sa_obj(cur_G_m,cur_E_m,cur_cost,pen_lambda);}iter++;double mv=rng.next_double();if(mv<0.24){int k=rng.next_int(0,N-2);if(can_adj_swap(k)){
int64_t dG_m,dE_m;__int128 dCost;adj_swap_delta(k,dG_m,dE_m,dCost);double new_obj=compute_sa_obj(cur_G_m+dG_m,cur_E_m+dE_m,cur_cost+dCost,pen_lambda);
double delta=new_obj-cur_obj;if(delta>=0.0||(delta>-14.0*T&&rng.next_double()<exp(delta/T))){apply_adj_swap(k,dG_m,dE_m,dCost);cur_obj=new_obj;record_best();
}}}else if(mv<0.44){int i=rng.next_int(0,N-1);int u=pi[i];bool use_succ=(rng.next_double()<0.5);const auto& plist=use_succ?top_succ[u]:top_pred[u];if(!plist.empty()){
int v=plist[rng.next_int(0,(int)(plist.size())-1)];int pv=pos[v];int j=use_succ?(pv>i?pv-1:pv):(pv<i?pv+1:pv);if(j>=0&&j<N&&can_shift(i,j)){int64_t dG_m,dE_m;
__int128 dCost;shift_delta(i,j,dG_m,dE_m,dCost);double new_obj=compute_sa_obj(cur_G_m+dG_m,cur_E_m+dE_m,cur_cost+dCost,pen_lambda);double delta=new_obj-cur_obj;
if(delta>=0.0||(delta>-14.0*T&&rng.next_double()<exp(delta/T))){apply_shift(i,j,dG_m,dE_m,dCost);cur_obj=new_obj;record_best();}}}}else if(mv<0.64){int i=rng.next_int(0,N-1);
int lo=max(prop_l[pi[i]],i-span_shift);int hi=min(prop_r[pi[i]],i+span_shift);if(lo<hi){int j=rng.next_int(lo,hi);if(can_shift(i,j)){int64_t dG_m,dE_m;
__int128 dCost;shift_delta(i,j,dG_m,dE_m,dCost);double new_obj=compute_sa_obj(cur_G_m+dG_m,cur_E_m+dE_m,cur_cost+dCost,pen_lambda);double delta=new_obj-cur_obj;
if(delta>=0.0||(delta>-14.0*T&&rng.next_double()<exp(delta/T))){apply_shift(i,j,dG_m,dE_m,dCost);cur_obj=new_obj;record_best();}}}}else if(mv<0.84){int i=rng.next_int(0,N-2);
int j=rng.next_int(i+1,N-1);if(can_swap(i,j)){int64_t dG_m,dE_m;__int128 dCost;swap_delta(i,j,dG_m,dE_m,dCost);double new_obj=compute_sa_obj(cur_G_m+dG_m,cur_E_m+dE_m,cur_cost+dCost,pen_lambda);
double delta=new_obj-cur_obj;if(delta>=0.0||(delta>-14.0*T&&rng.next_double()<exp(delta/T))){apply_swap(i,j,dG_m,dE_m,dCost);cur_obj=new_obj;record_best();
}}}else if(mv<0.94){double rp=rng.next_double();int L=(rp<0.55)?2:((rp<0.85)?3:4);if(N>L){int i=rng.next_int(0,N-L);int lo=max(0,i-40),hi=min(N-L,i+40);
if(lo<hi){int j=rng.next_int(lo,hi);if(can_block_shift(i,L,j)){int64_t dG_m,dE_m;__int128 dCost;block_shift_delta(i,L,j,dG_m,dE_m,dCost);double new_obj=compute_sa_obj(cur_G_m+dG_m,cur_E_m+dE_m,cur_cost+dCost,pen_lambda);
double delta=new_obj-cur_obj;if(delta>=0.0||(delta>-14.0*T&&rng.next_double()<exp(delta/T))){apply_block_shift(i,L,j,dG_m,dE_m,dCost);cur_obj=new_obj;
record_best();}}}}}else{if(N>=4){int i=rng.next_int(0,N-3);int j=rng.next_int(i+2,min(N-1,i+14));try_2opt(i,j,T,pen_lambda,cur_obj);}}if(iter-last_lns>=4096ULL){
last_lns=iter;if(timer.elapsed()>=sa_end)break;if(cur_cost>B||rng.next_double()<0.28){pi=best_pi;rebuild_aux();cur_obj=compute_sa_obj(cur_G_m,cur_E_m,cur_cost,pen_lambda);
}else{double kick_r=rng.next_double();if(N>=10&&kick_r<0.50){int k_lo=min(6,N/3),k_hi=min(12,N/3);scatter_lns(rng.next_int(k_lo,k_hi));}else if(N>=8&&kick_r<0.65){
try_double_bridge_fast(12,1.0,false,false);}else if(N>=6){int wlen=rng.next_int(4,min(N,18));int L=rng.next_int(0,N-wlen);lns_window(L,L+wlen-1);}cur_obj=compute_sa_obj(cur_G_m,cur_E_m,cur_cost,pen_lambda);
}}}pi=best_pi;rebuild_aux();best_shift_polish(1);block_relocate_polish(28,1);sop_3opt_polish(1);if(N>18){for(int r=0;r<24&&N>=12&&timer.elapsed()<3.48;++r){
int k_lo=min(18,max(4,N/4)),k_hi=min(26,max(k_lo,N/3));if(regret2_ruin_recreate(rng.next_int(k_lo,k_hi),r&1)){best_shift_polish(1);}}for(int r=0;r<10&&N>=8&&timer.elapsed()<3.63;++r){
pi=best_pi;rebuild_aux();try_double_bridge_fast(20,0.988,true,true);}pi=best_pi;rebuild_aux();gls_polish_phase(3.76,gls_alpha);pi=best_pi;rebuild_aux();
ejection_chain_2level(3.84);scattered_slot_dp_phase(3.92);int KB=min(N,18);if(KB>=13&&timer.elapsed()<3.97){int stepB=(N>180)?6:3;for(int L=0;L+KB<=N&&timer.elapsed()<3.97;L+=stepB){
beam_window_dp(L,KB,48);}if(N>KB&&timer.elapsed()<3.97){beam_window_dp(N-KB,KB,48);}}int K12=min(N,12);if(K12>=2&&timer.elapsed()<4.02){int step=(N>180)?4:2;
for(int pass=0;pass<2&&timer.elapsed()<4.02;++pass){bool any_imp=false;for(int L=(pass % step);L+K12<=N&&timer.elapsed()<4.02;L+=step){if(exact_window_dp(L,K12))any_imp=true;
}if(N>K12&&timer.elapsed()<4.02){if(exact_window_dp(N-K12,K12))any_imp=true;}if(!any_imp)break;}}}best_shift_polish(1);block_relocate_polish(28,1);local_polish(4);
for(int k=0;k<N;++k){if (k > 0) cout << ' ';cout<<(best_pi[k]+1);}cout << '\n';}};int main(){ios_base::sync_with_stdio(false);cin.tie(nullptr);SolverV5Beam solver;
solver.solve();return 0;}
