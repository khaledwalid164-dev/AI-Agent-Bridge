#if defined(__GNUC__)&&!defined(__clang__)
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
using namespace std;using I64=int64_t;using I128=__int128;using DB=double;template<class T>using VEC=vector<T>;namespace FastIO{static constexpr size_t BUF_SIZE=1<<20;
static char buf[BUF_SIZE];static size_t buf_pos=0,buf_len=0;static inline int next_char(){if(buf_pos>=buf_len){buf_len=fread(buf,1,BUF_SIZE,stdin);buf_pos=0;
if(buf_len==0)return EOF;}return static_cast<unsigned char>(buf[buf_pos++]);}static inline bool skip_ws(int&c){c=next_char();while(c!=EOF&&c<=' ')c=next_char();
return c!=EOF;}static inline long long read_ll(){int c;if(!skip_ws(c))return 0;long long v=0;while(c>='0'&&c<='9'){v=v*10+(c-'0');c=next_char();}return v;
}static inline int read_int(){return(int)(read_ll());}static inline int32_t read_milli(){int c;if(!skip_ws(c))return 0;int32_t ip=0;while(c>='0'&&c<='9'){
ip=ip*10+(c-'0');c=next_char();}int32_t fp=0;if(c=='.'){int mult=100;c=next_char();while(c>='0'&&c<='9'){fp+=(c-'0')*mult;mult/=10;c=next_char();}}return ip*1000+fp;
}}struct Timer{chrono::steady_clock::time_point start_tp;DB limit_sec;explicit Timer(DB limit_s=4.05):start_tp(chrono::steady_clock::now()),limit_sec(limit_s){
}inline DB q4e()const{return chrono::duration<DB>(chrono::steady_clock::now()-start_tp).count();}inline DB q4d()const{return limit_sec-q4e();}};struct XorShift64{
uint64_t state;explicit XorShift64(uint64_t seed=88172645463325252ULL):state(seed){}inline uint64_t q4c(){uint64_t x=state;x^=x<<13;x^=x>>7;x^=x<<17;return state=x;
}inline int q4b(int lo,int hi){if(hi<=lo)return lo;return lo+(int)(q4c()%(uint64_t)(hi-lo+1));
}inline DB q4a(){return(DB)(q4c()>>11)*(1.0/9007199254740992.0);
}};struct Bitset512{uint64_t w[8];inline void clear(){memset(w,0,sizeof(w));}inline void set(int b){w[b>>6]|=(1ULL<<(b&63));}inline void reset(int b){
w[b>>6]&=~(1ULL<<(b&63));}inline bool test(int b)const{return(w[b>>6]>>(b&63))&1ULL;}inline void or_with(const Bitset512&o){for(int i=0;i<8;++i)w[i]|=o.w[i];
}inline bool q49(const Bitset512&o)const{for(int i=0;i<8;++i){if(w[i]&o.w[i])return true;}return false;}};class SolverV5Beam{private:Timer timer;XorShift64 rng;
int N=0,M=0;long long L0=0,B=0;VEC<int32_t>Q_m;VEC<long long>O,pin,pout;VEC<int32_t>S_m,R_m;VEC<VEC<int>>adj,q38;VEC<uint8_t>q39;VEC<int>q3a,q3b;VEC<int>q3c,q3d;
VEC<int>q2d;VEC<Bitset512>q3e;VEC<Bitset512>q3f;static constexpr int TOP_K=16;VEC<VEC<int>>q36,q37;I64 Q_sum_m=0;DB U_val=0.0;VEC<int>pi,pos;VEC<int>q2b,q2c;
VEC<I128>P_O,P_pin;I128 q02=0;I64 q03=0,q04=0;VEC<int>q32;DB q2f=-1.0;I64 q31=0;I128 q30=0;bool q2e=false;VEC<uint8_t>pen;VEC<DB>q34;VEC<int8_t>q35;VEC<I128>q33;
inline uint8_t q4f(int u,int v)const{return pen[u*N+v];}inline int32_t q08(int u,int v)const{return S_m[u*N+v];}inline int32_t q09(int u,int v)const{return R_m[u*N+v];
}inline bool q50(int u,int v)const{return q39[u*N+v]!=0;}inline DB q00(I64 G_m,I64 E_m,I128 cost)const{if(cost>B)return 0.0;DB qg=(DB)(Q_sum_m+G_m)*0.001;
DB quality=(U_val>0.0)?(qg/U_val):1.0;DB e_val=(DB)(E_m)*0.001;return 100.0*quality*exp(-(DB)(cost)/(DB)(B))*exp(-0.002*e_val);}inline DB q01(I64 G_m,I64 E_m,I128 cost,DB q52)const{
DB q_term=(U_val>0.0)?log(max(1e-18,(DB)(Q_sum_m+G_m)*0.001)):0.0;
DB c_ratio=(DB)(cost)/(DB)(B);DB e_term=-0.002*((DB)(E_m)*0.001);DB obj=q_term-c_ratio+e_term;
if(cost>B){DB over=(DB)(cost-B)/(DB)(B);DB quad=(q2e&&(DB)(q30)>0.96*(DB)(B))?4.0:10.0;obj-=q52*(over+over*over*quad);}return obj;}void q48(const VEC<int>&perm,I128&out_cost,I64&out_G_m,I64&out_E_m)const{
I128 ctx=L0,cost=0;I64 G_m=0,E_m=0;int sz=(int)(perm.size());for(int k=0;k<sz;++k){int u=perm[k];cost+=(I128)(pin[u])*ctx+(I128)(pout[u])*O[u];ctx+=O[u];
if(k+1<sz){int v=perm[k+1];G_m+=q08(u,v);E_m+=q09(u,v);}}out_cost=cost;out_G_m=G_m;out_E_m=E_m;}void q05(){P_O[0]=0;P_pin[0]=0;for(int k=0;k<N;++k){int u=pi[k];
pos[u]=k;P_O[k+1]=P_O[k]+O[u];P_pin[k+1]=P_pin[k]+pin[u];}for(int u=0;u<N;++u){int mn=N;for(int v:adj[u])mn=min(mn,pos[v]);q2b[u]=mn;int mx=-1;for(int p:q38[u])mx=max(mx,pos[p]);
q2c[u]=mx;}q48(pi,q02,q03,q04);}void q2a(int l_idx,int r_idx){for(int k=l_idx;k<=r_idx;++k)pos[pi[k]]=k;for(int k=l_idx;k<N;++k){int u=pi[k];P_O[k+1]=P_O[k]+O[u];
P_pin[k+1]=P_pin[k]+pin[u];}}inline void q07(int u){int mn=N;for(int v:adj[u])mn=min(mn,pos[v]);q2b[u]=mn;int mx=-1;for(int p:q38[u])mx=max(mx,pos[p]);
q2c[u]=mx;for(int v:adj[u]){int m2=-1;for(int p:q38[v])m2=max(m2,pos[p]);q2c[v]=m2;}for(int p:q38[u]){int m2=N;for(int v:adj[p])m2=min(m2,pos[v]);q2b[p]=m2;
}}void q06(){if(q02<=B){DB pts=q00(q03,q04,q02);if(!q2e||pts>q2f){q2f=pts;q31=q03;q30=q02;q32=pi;q2e=true;}}}void q19(){q3c=q3a;q3d=q3b;VEC<int>indeg(N,0);
for(int u=0;u<N;++u){for(int v:adj[u])indeg[v]++;}VEC<int>q;q.reserve(N);for(int u=0;u<N;++u){if(indeg[u]==0)q.push_back(u);
}q2d.clear();q2d.reserve(N);
for(size_t head=0;head<q.size();++head){int u=q[head];q2d.push_back(u);for(int v:adj[u]){if(--indeg[v]==0)q.push_back(v);}}for(int it=0;it<4;++it){for(int u:q2d){
for(int v:adj[u])q3c[v]=max(q3c[v],q3c[u]+1);}for(int i=N-1;i>=0;--i){int u=q2d[i];for(int v:adj[u])q3d[u]=min(q3d[u],q3d[v]-1);}}q3e.assign(N,Bitset512{});
q3f.assign(N,Bitset512{});for(int i=N-1;i>=0;--i){int u=q2d[i];q3e[u].clear();for(int v:adj[u]){q3e[u].set(v);q3e[u].or_with(q3e[v]);}}for(int i=0;i<N;++i){
int u=q2d[i];q3f[u].clear();for(int p:q38[u]){q3f[u].set(p);q3f[u].or_with(q3f[p]);}}}static void q18(int n,const VEC<I64>&cost,VEC<int>&rowsol,VEC<I64>&u,VEC<I64>&v){
static constexpr I64 INF_C=10000000000000000LL;rowsol.assign(n,-1);VEC<int>colsol(n,-1),matches(n,0);u.assign(n,0);v.assign(n,0);for(int j=n-1;j>=0;--j){
I64 mn=INF_C;int imin=0;for(int i=0;i<n;++i){I64 c=cost[(size_t)(i)*n+j];if(c<mn){mn=c;imin=i;}}v[j]=mn;if(++matches[imin]==1){rowsol[imin]=j;colsol[j]=imin;
}}VEC<int>free_rows;free_rows.reserve(n);for(int i=0;i<n;++i){if(matches[i]==0){free_rows.push_back(i);}else if(matches[i]==1){int j1=rowsol[i];I64 mu=INF_C;
const I64*ci=&cost[(size_t)(i)*n];for(int j=0;j<n;++j){if(j!=j1&&ci[j]<INF_C){I64 val=ci[j]-v[j];if(val<mu)mu=val;}}if(mu<INF_C/4)v[j1]-=mu;}}for(int pass=0;pass<2;++pass){
int k=0;int numfree=(int)(free_rows.size());int new_free=0;int steps=0,max_steps=n*4;while(k<numfree){int i=free_rows[k++];if(++steps>max_steps){free_rows[new_free++]=i;
while(k<numfree)free_rows[new_free++]=free_rows[k++];
break;}const I64*ci=&cost[(size_t)(i)*n];I64 umin=INF_C,usubmin=INF_C;int j1=-1,j2=-1;for(int j=0;j<n;++j){
if(ci[j]>=INF_C)continue;I64 h=ci[j]-v[j];if(h<usubmin){if(h>=umin){usubmin=h;j2=j;}else{usubmin=umin;umin=h;j2=j1;j1=j;}}}if(j1<0)continue;int i0=colsol[j1];
if(umin<usubmin&&usubmin<INF_C/4){v[j1]-=(usubmin-umin);}else if(i0>=0&&j2>=0){j1=j2;i0=colsol[j2];}rowsol[i]=j1;colsol[j1]=i;if(i0>=0){if(umin<usubmin&&usubmin<INF_C/4){
free_rows[--k]=i0;}else{free_rows[new_free++]=i0;}}}free_rows.resize(new_free);}VEC<int>collist(n),pred(n);VEC<I64>d(n);for(int i=0;i<n;++i)collist[i]=i;
for(int f:free_rows){const I64*cf=&cost[(size_t)(f)*n];for(int j=0;j<n;++j){d[j]=(cf[j]<INF_C)?(cf[j]-v[j]):INF_C;pred[j]=f;}int low=0,up=0,last=0,end_j=-1;
I64 min_d=0;bool found=false;while(!found){if(up==low){last=low-1;min_d=d[collist[up++]];for(int k=up;k<n;++k){int j=collist[k];I64 h=d[j];if(h<=min_d){
if(h<min_d){up=low;min_d=h;}collist[k]=collist[up];collist[up++]=j;}}for(int k=low;k<up;++k){if(colsol[collist[k]]<0){end_j=collist[k];found=true;break;
}}}if(!found){int j1=collist[low++];int i=colsol[j1];const I64*ci=&cost[(size_t)(i)*n];I64 v1=ci[j1]-v[j1]-min_d;for(int k=up;k<n;++k){int j=collist[k];
if(ci[j]>=INF_C)continue;I64 h=ci[j]-v[j]-v1;if(h<d[j]){pred[j]=i;if(h==min_d){if(colsol[j]<0){end_j=j;found=true;break;}else{collist[k]=collist[up];collist[up++]=j;
}}d[j]=h;}}}}for(int k=0;k<=last;++k){int j1=collist[k];v[j1]+=d[j1]-min_d;}int j=end_j;while(j>=0){int i=pred[j];colsol[j]=i;int j_old=rowsol[i];
rowsol[i]=j;
if(i==f)break;j=j_old;}}for(int i=0;i<n;++i){if(rowsol[i]>=0)u[i]=cost[(size_t)(i)*n+rowsol[i]]-v[rowsol[i]];}}void q17(DB alpha){q36.assign(N,{});q37.assign(N,{});
static constexpr I64 INF_C=10000000000000000LL;int m_sz=N+1;VEC<DB>w_mat((size_t)(N)*N,-1e18);DB w_min=0.0,w_max=0.0;for(int i=0;i<N;++i){for(int j=0;j<N;++j){
if(i==j||q3f[i].test(j))continue;if(max(q3c[i],q3c[j]-1)>min(q3d[i],q3d[j]-1))continue;if(q3e[i].q49(q3f[j]))continue;DB w=alpha*((DB)(q08(i,j))*0.001)-0.002*((DB)(q09(i,j))*0.001);
w_mat[(size_t)(i)*N+j]=w;w_min=min(w_min,w);w_max=max(w_max,w);}}DB scale=min(1e9,1e12/max(1e-6,w_max-w_min));VEC<I64>cost((size_t)(m_sz)*m_sz,INF_C);
I64 zero_c=llround(w_max*scale);for(int j=0;j<N;++j){if(q3c[j]==0)cost[j+1]=zero_c;if(q3d[j]==N-1)cost[(size_t)(j+1)*m_sz]=zero_c;}for(int i=0;i<N;++i){
I64*ci=&cost[(size_t)(i+1)*m_sz];const DB*wi=&w_mat[(size_t)(i)*N];for(int j=0;j<N;++j){if(wi[j]>-1e17)ci[j+1]=llround((w_max-wi[j])*scale);}}VEC<int>rowsol;
VEC<I64>u_pot,v_pot;q18(m_sz,cost,rowsol,u_pot,v_pot);struct CandEdge{I64 rc,raw;int v;};VEC<CandEdge>cs,cp;cs.reserve(N);cp.reserve(N);auto cmp=[](const CandEdge&a,const CandEdge&b){
if(a.rc!=b.rc)return a.rc<b.rc;return a.raw<b.raw;};for(int u=0;u<N;++u){cs.clear();cp.clear();for(int v=0;v<N;++v){if(u==v)continue;I64 cuv=cost[(size_t)(u+1)*m_sz+(v+1)];
if(cuv<INF_C){cs.push_back({cuv-u_pot[u+1]-v_pot[v+1],cuv,v});}I64 cvu=cost[(size_t)(v+1)*m_sz+(u+1)];if(cvu<INF_C){cp.push_back({cvu-u_pot[v+1]-v_pot[u+1],cvu,v});
}}int ks=min(TOP_K,(int)(cs.size()));
if(ks>0){partial_sort(cs.begin(),cs.begin()+ks,cs.end(),cmp);for(int i=0;i<ks;++i)q36[u].push_back(cs[i].v);}int kp=min(TOP_K,(int)(cp.size()));
if(kp>0){partial_sort(cp.begin(),cp.begin()+kp,cp.end(),cmp);for(int i=0;i<kp;++i)q37[u].push_back(cp[i].v);}}}void q16(DB deadline_sec){VEC<int>q54(N);
for(int i=0;i<N;++i)q54[i]=i;sort(q54.begin(),q54.end(),[&](int a,int b){I128 lhs=(I128)(pin[a])*O[b];I128 rhs=(I128)(pin[b])*O[a];if(lhs!=rhs)return lhs>rhs;if(pin[a]!=pin[b])return pin[a]>pin[b];if(O[a]!=O[b])return O[a]<O[b];return a<b;});
VEC<int>q55(N);for(int r=0;r<N;++r)q55[q54[r]]=r;VEC<Bitset512>q56(N);for(int r=0;r<N;++r){q56[r].clear();int u=q54[r];for(int p:q38[u])q56[r].set(q55[p]);
}I128 c_min_128=0;I128 pref_o_128=L0;for(int r=0;r<N;++r){int u=q54[r];c_min_128+=(I128)(pin[u])*pref_o_128+(I128)(pout[u])*O[u];pref_o_128+=O[u];}VEC<uint64_t>zobrist(N);
for(int r=0;r<N;++r)zobrist[r]=rng.q4c();DB wG=(U_val>0.0)?(1.0/max(1.0,(DB)(Q_sum_m)*0.001+40.0*(N-1))):0.0;DB wE=0.002*0.001;DB wC=1.0/(DB)(B);VEC<DB>best_out_s(N,0.0);
for(int u=0;u<N;++u){DB mx=0.0;for(int v=0;v<N;++v){if(u!=v&&!q50(v,u)){mx=max(mx,(DB)(q08(u,v))*0.001);}}best_out_s[u]=mx;}struct BeamCfg{DB beta_eff;
DB eta;int width;};BeamCfg cfgs[]={{1.0,0.15,160},{0.2,0.20,144},{2.5,0.05,160},{0.5,0.30,144},{4.5,0.00,128},{1.6,0.50,128},};struct BeamState{Bitset512 unplaced;
uint64_t hash;DB score;I128 regret;int16_t last_u;int32_t parent;};struct Cand{uint64_t hash;DB score;I128 regret;int32_t parent;int16_t r;};int words=(N+63)>>6;

Bitset512 init_unplaced;init_unplaced.clear();uint64_t init_hash=0;for(int r=0;r<N;++r){init_unplaced.set(r);init_hash^=zobrist[r];}VEC<int>cnt(N);VEC<int>cand_perm(N);
DB last_sweep_dt=0.0;for(int s=0;s<6;++s){DB el=timer.q4e();if(s>0&&(el>=deadline_sec||el+last_sweep_dt*1.15>deadline_sec))break;DB sw_t0=el;const auto&cfg=cfgs[s];
int bw=(N>300)?min(cfg.width,64):cfg.width;VEC<VEC<BeamState>>layers(N);VEC<BeamState>cur_layer;cur_layer.push_back({init_unplaced,init_hash,0.0,0,-1,-1});
bool ok=true;for(int k=0;k<N;++k){if(timer.q4d()<0.25){ok=false;break;}VEC<Cand>cands;cands.reserve(cur_layer.size()*12);for(int p_idx=0;p_idx<(int)(cur_layer.size());++p_idx){
const auto&st=cur_layer[p_idx];memset(cnt.data()+k,0,sizeof(int)*(size_t)(N-k));for(int wi=0;wi<words;++wi){uint64_t m=st.unplaced.w[wi];while(m){int b=__builtin_ctzll(m);
m&=m-1;int r=(wi<<6)+b;int dr=q3d[q54[r]];if(dr<k)dr=k;cnt[dr]++;}}int acc=0;int max_allowed_r=N-1;bool hall_ok=true;for(int d=k;d<N;++d){acc+=cnt[d];
int cap=d-k+1;if(acc>cap){hall_ok=false;break;}if(acc==cap&&max_allowed_r==N-1){max_allowed_r=d;}}if(!hall_ok)continue;I128 pref_pin=0,pref_O=0;for(int wi=0;wi<words;++wi){
uint64_t m=st.unplaced.w[wi];while(m){int b=__builtin_ctzll(m);m&=m-1;int r=(wi<<6)+b;int u=q54[r];if(q3c[u]<=k&&k<=q3d[u]&&q3d[u]<=max_allowed_r&&!q56[r].q49(st.unplaced)){
I128 dreg=(I128)(O[u])*pref_pin-(I128)(pin[u])*pref_O;I128 new_reg=st.regret+dreg;if(c_min_128+new_reg<=(I128)(B)){DB g=(st.last_u>=0)?((DB)(q08(st.last_u,u))*0.001):0.0;
DB e=(st.last_u>=0)?(DB)(q09(st.last_u,u)):0.0;
DB edf_b=1.0/(DB)(q3d[u]-k+1);DB sc=st.score+wG*g-wE*e-cfg.beta_eff*wC*(DB)(dreg)+cfg.eta*(0.001*edf_b+wG*best_out_s[u]);
cands.push_back({st.hash^zobrist[r],sc,new_reg,p_idx,(int16_t)(r)});}}pref_pin+=pin[u];pref_O+=O[u];}}}if(cands.empty()){ok=false;break;}sort(cands.begin(),cands.end(),[](const Cand&a,const Cand&b){if(a.hash!=b.hash)return a.hash<b.hash;return a.score>b.score;});
int w_idx=0;for(int i=0;i<(int)(cands.size());++i){if(w_idx==0||cands[i].hash!=cands[w_idx-1].hash){cands[w_idx++]=cands[i];}}cands.resize(w_idx);if((int)(cands.size())>bw){
nth_element(cands.begin(),cands.begin()+bw,cands.end(),[](const Cand&a,const Cand&b){return a.score>b.score;});cands.resize(bw);}VEC<BeamState>nxt_layer;
nxt_layer.reserve(cands.size());for(const auto&c:cands){BeamState ns;ns.unplaced=cur_layer[c.parent].unplaced;ns.unplaced.reset(c.r);ns.hash=c.hash;ns.score=c.score;
ns.regret=c.regret;ns.last_u=(int16_t)(q54[c.r]);ns.parent=c.parent;nxt_layer.push_back(ns);}layers[k]=std::move(nxt_layer);cur_layer=layers[k];}if(ok&&!layers[N-1].empty()){
int top_check=min(2,(int)(layers[N-1].size()));sort(layers[N-1].begin(),layers[N-1].end(),[](const BeamState&a,const BeamState&b){return a.score>b.score;});
for(int t=0;t<top_check;++t){int cur=t;for(int k=N-1;k>=0;--k){cand_perm[k]=layers[k][cur].last_u;cur=layers[k][cur].parent;}pi=cand_perm;q05();if(q02<=B){
q45(2);if(t==0&&timer.q4e()<deadline_sec)q1e(1);}}}last_sweep_dt=timer.q4e()-sw_t0;}}bool q41(DB w_wspt,DB w_collab,DB w_risk,DB w_edf,DB noise,VEC<int>&out_perm){
out_perm.clear();
out_perm.reserve(N);VEC<int>indeg(N,0);for(int u=0;u<N;++u){for(int v:adj[u])indeg[v]++;}VEC<int>ready;ready.reserve(N);for(int u=0;u<N;++u){
if(indeg[u]==0)ready.push_back(u);}VEC<uint8_t>used(N,0);int prev_u=-1;for(int k=0;k<N;++k){for(int u=0;u<N;++u){if(!used[u]&&q3d[u]<k)return false;}int urgent_u=-1,urgent_cnt=0;
for(int u:ready){if(q3c[u]<=k&&q3d[u]==k){urgent_u=u;urgent_cnt++;}}if(urgent_cnt>1)return false;int best_u=-1;if(urgent_cnt==1){best_u=urgent_u;}else{
DB best_sc=-1e30;for(int u:ready){if(q3c[u]>k||q3d[u]<k)continue;DB wspt=(DB)(pin[u])/max(1.0,(DB)(O[u]));DB slack=(DB)(q3d[u]-k+1);DB edf_b=100.0/slack;
DB g_val=(prev_u>=0)?((DB)(q08(prev_u,u))*0.001):0.0;DB r_val=(prev_u>=0)?((DB)(q09(prev_u,u))*0.001):0.0;DB sc=w_wspt*wspt+w_collab*g_val-w_risk*r_val+w_edf*edf_b+noise*rng.q4a();
if(sc>best_sc){best_sc=sc;best_u=u;}}}if(best_u==-1)return false;out_perm.push_back(best_u);used[best_u]=1;prev_u=best_u;for(size_t i=0;i<ready.size();++i){
if(ready[i]==best_u){ready[i]=ready.back();ready.pop_back();break;}}for(int v:adj[best_u]){if(--indeg[v]==0)ready.push_back(v);}}return(int)(out_perm.size())==N;
}inline bool q26(int k)const{int u=pi[k],v=pi[k+1];return(k+1<=q3d[u])&&(k>=q3c[v])&&!q50(u,v);}inline void q24(int k,I64&dG_m,I64&dE_m,I128&dCost)const{
int u=pi[k],v=pi[k+1];dCost=(I128)(pin[u])*O[v]-(I128)(pin[v])*O[u];dG_m=(I64)(q08(v,u))-q08(u,v);dE_m=(I64)(q09(v,u))-q09(u,v);if(k>0){int p=pi[k-1];
dG_m+=(I64)(q08(p,v))-q08(p,u);dE_m+=(I64)(q09(p,v))-q09(p,u);}if(k+2<N){int nx=pi[k+2];
dG_m+=(I64)(q08(u,nx))-q08(v,nx);dE_m+=(I64)(q09(u,nx))-q09(v,nx);
}}inline void q25(int k,I64 dG_m,I64 dE_m,I128 dCost){int u=pi[k],v=pi[k+1];pi[k]=v;pi[k+1]=u;pos[v]=k;pos[u]=k+1;P_O[k+1]=P_O[k]+O[v];P_pin[k+1]=P_pin[k]+pin[v];
q03+=dG_m;q04+=dE_m;q02+=dCost;q07(u);q07(v);}inline bool q29(int i,int j)const{if(i>=j)return false;int u=pi[i],v=pi[j];if(j<q3c[u]||j>q3d[u])return false;
if(i<q3c[v]||i>q3d[v])return false;return(j<q2b[u])&&(i>q2c[v]);}inline void q27(int i,int j,I64&dG_m,I64&dE_m,I128&dCost)const{if(j==i+1){q24(i,dG_m,dE_m,dCost);
return;}int u=pi[i],v=pi[j];I128 sumO=P_O[j]-P_O[i+1];I128 sumPin=P_pin[j]-P_pin[i+1];dCost=(I128)(O[v]-O[u])*sumPin+(I128)(pin[u]-pin[v])*sumO+(I128)(pin[u])*O[v]-(I128)(pin[v])*O[u];
dG_m=0;dE_m=0;if(i>0){dG_m+=(I64)(q08(pi[i-1],v))-q08(pi[i-1],u);dE_m+=(I64)(q09(pi[i-1],v))-q09(pi[i-1],u);}dG_m+=(I64)(q08(v,pi[i+1]))-q08(u,pi[i+1]);
dE_m+=(I64)(q09(v,pi[i+1]))-q09(u,pi[i+1]);dG_m+=(I64)(q08(pi[j-1],u))-q08(pi[j-1],v);dE_m+=(I64)(q09(pi[j-1],u))-q09(pi[j-1],v);if(j+1<N){dG_m+=(I64)(q08(u,pi[j+1]))-q08(v,pi[j+1]);
dE_m+=(I64)(q09(u,pi[j+1]))-q09(v,pi[j+1]);}}inline void q28(int i,int j,I64 dG_m,I64 dE_m,I128 dCost){int u=pi[i],v=pi[j];pi[i]=v;pi[j]=u;q2a(i,j);q03+=dG_m;
q04+=dE_m;q02+=dCost;q07(u);q07(v);}bool q23(int i,int j)const{if(i==j)return false;int u=pi[i];if(j<q3c[u]||j>q3d[u])return false;if(j>i){if(j>=q2b[u])return false;
for(int k=i+1;k<=j;++k){if(k-1<q3c[pi[k]])return false;}}else{if(j<=q2c[u])return false;for(int k=j;k<i;++k){if(k+1>q3d[pi[k]])return false;
}}return true;
}inline void q21(int i,int j,I64&dG_m,I64&dE_m,I128&dCost)const{int u=pi[i];dG_m=0;dE_m=0;if(j>i){I128 sumO=P_O[j+1]-P_O[i+1];I128 sumPin=P_pin[j+1]-P_pin[i+1];
dCost=(I128)(pin[u])*sumO-(I128)(O[u])*sumPin;if(i>0){dG_m-=q08(pi[i-1],u);dE_m-=q09(pi[i-1],u);}dG_m-=q08(u,pi[i+1]);dE_m-=q09(u,pi[i+1]);if(i>0){dG_m+=q08(pi[i-1],pi[i+1]);
dE_m+=q09(pi[i-1],pi[i+1]);}dG_m+=q08(pi[j],u);dE_m+=q09(pi[j],u);if(j+1<N){dG_m-=q08(pi[j],pi[j+1]);dE_m-=q09(pi[j],pi[j+1]);dG_m+=q08(u,pi[j+1]);dE_m+=q09(u,pi[j+1]);
}}else{I128 sumO=P_O[i]-P_O[j];I128 sumPin=P_pin[i]-P_pin[j];dCost=(I128)(O[u])*sumPin-(I128)(pin[u])*sumO;dG_m-=q08(pi[i-1],u);dE_m-=q09(pi[i-1],u);if(i+1<N){
dG_m-=q08(u,pi[i+1]);dE_m-=q09(u,pi[i+1]);dG_m+=q08(pi[i-1],pi[i+1]);dE_m+=q09(pi[i-1],pi[i+1]);}if(j>0){dG_m-=q08(pi[j-1],pi[j]);dE_m-=q09(pi[j-1],pi[j]);
dG_m+=q08(pi[j-1],u);dE_m+=q09(pi[j-1],u);}dG_m+=q08(u,pi[j]);dE_m+=q09(u,pi[j]);}}inline void q22(int i,int j,I64 dG_m,I64 dE_m,I128 dCost){int u=pi[i];
int lo=min(i,j),hi=max(i,j);if(j>i){for(int k=i;k<j;++k)pi[k]=pi[k+1];}else{for(int k=i;k>j;--k)pi[k]=pi[k-1];}pi[j]=u;q2a(lo,hi);q03+=dG_m;q04+=dE_m;
q02+=dCost;for(int k=lo;k<=hi;++k)q07(pi[k]);}bool q0e(int i,int L,int j)const{if(i==j||i+L>N||j<0||j+L>N)return false;for(int t=0;t<L;++t){int u=pi[i+t];
int np=j+t;if(np<q3c[u]||np>q3d[u])return false;}if(j>i){int end_k=j+L-1;for(int k=i+L;k<=end_k;++k){int w=pi[k];if(k-L<q3c[w])return false;for(int t=0;t<L;++t){
if(q50(pi[i+t],w))return false;}}}else{for(int k=j;k<i;++k){int w=pi[k];
if(k+L>q3d[w])return false;for(int t=0;t<L;++t){if(q50(w,pi[i+t]))return false;
}}}return true;}inline void q0c(int i,int L,int j,I64&dG_m,I64&dE_m,I128&dCost)const{I128 blkO=P_O[i+L]-P_O[i];I128 blkPin=P_pin[i+L]-P_pin[i];int first_u=pi[i],last_u=pi[i+L-1];
dG_m=0;dE_m=0;if(j>i){int end_k=j+L-1;I128 midO=P_O[end_k+1]-P_O[i+L];I128 midPin=P_pin[end_k+1]-P_pin[i+L];dCost=blkPin*midO-blkO*midPin;if(i>0){dG_m-=q08(pi[i-1],first_u);
dE_m-=q09(pi[i-1],first_u);}dG_m-=q08(last_u,pi[i+L]);dE_m-=q09(last_u,pi[i+L]);if(i>0){dG_m+=q08(pi[i-1],pi[i+L]);dE_m+=q09(pi[i-1],pi[i+L]);}dG_m+=q08(pi[end_k],first_u);
dE_m+=q09(pi[end_k],first_u);if(end_k+1<N){dG_m-=q08(pi[end_k],pi[end_k+1]);dE_m-=q09(pi[end_k],pi[end_k+1]);dG_m+=q08(last_u,pi[end_k+1]);dE_m+=q09(last_u,pi[end_k+1]);
}}else{I128 midO=P_O[i]-P_O[j];I128 midPin=P_pin[i]-P_pin[j];dCost=blkO*midPin-blkPin*midO;dG_m-=q08(pi[i-1],first_u);dE_m-=q09(pi[i-1],first_u);if(i+L<N){
dG_m-=q08(last_u,pi[i+L]);dE_m-=q09(last_u,pi[i+L]);dG_m+=q08(pi[i-1],pi[i+L]);dE_m+=q09(pi[i-1],pi[i+L]);}if(j>0){dG_m-=q08(pi[j-1],pi[j]);dE_m-=q09(pi[j-1],pi[j]);
dG_m+=q08(pi[j-1],first_u);dE_m+=q09(pi[j-1],first_u);}dG_m+=q08(last_u,pi[j]);dE_m+=q09(last_u,pi[j]);}}void q0d(int i,int L,int j,I64 dG_m,I64 dE_m,I128 dCost){
VEC<int>buf(L);for(int t=0;t<L;++t)buf[t]=pi[i+t];int lo=min(i,j),hi=max(i+L-1,j+L-1);if(j>i){int shift_cnt=j-i;for(int k=0;k<shift_cnt;++k)pi[i+k]=pi[i+L+k];
}else{int shift_cnt=i-j;for(int k=shift_cnt-1;k>=0;--k)pi[j+L+k]=pi[j+k];}for(int t=0;t<L;++t)pi[j+t]=buf[t];
q2a(lo,hi);q03+=dG_m;q04+=dE_m;q02+=dCost;
for(int k=lo;k<=hi;++k)q07(pi[k]);}bool q51(int i,int j,DB T,DB q52,DB&cur_obj){if(j-i<2)return false;for(int a=i;a<=j;++a){int u=pi[a];int np=i+(j-a);
if(np<q3c[u]||np>q3d[u])return false;}for(int a=i;a<j;++a){for(int b=a+1;b<=j;++b){if(q50(pi[a],pi[b]))return false;}}I64 dG_m=0,dE_m=0;if(i>0){dG_m+=(I64)(q08(pi[i-1],pi[j]))-q08(pi[i-1],pi[i]);
dE_m+=(I64)(q09(pi[i-1],pi[j]))-q09(pi[i-1],pi[i]);}if(j+1<N){dG_m+=(I64)(q08(pi[i],pi[j+1]))-q08(pi[j],pi[j+1]);dE_m+=(I64)(q09(pi[i],pi[j+1]))-q09(pi[j],pi[j+1]);
}for(int k=i;k<j;++k){dG_m+=(I64)(q08(pi[k+1],pi[k]))-q08(pi[k],pi[k+1]);dE_m+=(I64)(q09(pi[k+1],pi[k]))-q09(pi[k],pi[k+1]);}I128 dCost=0;I128 ctx=L0+P_O[i];
for(int k=j;k>=i;--k){int u=pi[k];dCost+=(I128)(pin[u])*ctx;ctx+=O[u];}I128 old_ctx=L0+P_O[i];for(int k=i;k<=j;++k){int u=pi[k];dCost-=(I128)(pin[u])*old_ctx;
old_ctx+=O[u];}DB new_obj=q01(q03+dG_m,q04+dE_m,q02+dCost,q52);DB delta=new_obj-cur_obj;if(delta>=0.0||rng.q4a()<exp(delta/T)){reverse(pi.begin()+i,pi.begin()+j+1);
q2a(i,j);q03+=dG_m;q04+=dE_m;q02+=dCost;for(int k=i;k<=j;++k)q07(pi[k]);cur_obj=new_obj;q06();return true;}return false;}bool q44(){if(N<8)return false;
int span=min(N,96);int c0=(N>span)?rng.q4b(0,N-span):0;int c4=c0+span;int pts[3];for(int t=0;t<3;++t)pts[t]=rng.q4b(c0+1,c4-1);sort(pts,pts+3);if(pts[0]==c0||pts[0]==pts[1]||pts[1]==pts[2]||pts[2]==c4)return false;
int b[5]={c0,pts[0],pts[1],pts[2],c4};static const int perms[3][4]={{2,1,0,3},{1,3,0,2},{3,2,1,0}};int p_choice=rng.q4b(0,2);
const int*ord=perms[p_choice];
I128 blk_O[4],blk_pin[4];int first_u[4],last_u[4];for(int bi=0;bi<4;++bi){blk_O[bi]=P_O[b[bi+1]]-P_O[b[bi]];blk_pin[bi]=P_pin[b[bi+1]]-P_pin[b[bi]];first_u[bi]=pi[b[bi]];
last_u[bi]=pi[b[bi+1]-1];}I128 dCost=0;for(int x=0;x<4;++x){for(int y=x+1;y<4;++y){dCost+=blk_pin[ord[y]]*blk_O[ord[x]]-blk_pin[y]*blk_O[x];}}if(q02+dCost>B)return false;
I64 dG_m=0,dE_m=0;if(c0>0){int pprev=pi[c0-1];dG_m+=(I64)(q08(pprev,first_u[ord[0]]))-q08(pprev,first_u[0]);dE_m+=(I64)(q09(pprev,first_u[ord[0]]))-q09(pprev,first_u[0]);
}for(int idx=0;idx<3;++idx){dG_m+=(I64)(q08(last_u[ord[idx]],first_u[ord[idx+1]]))-q08(last_u[idx],first_u[idx+1]);dE_m+=(I64)(q09(last_u[ord[idx]],first_u[ord[idx+1]]))-q09(last_u[idx],first_u[idx+1]);
}if(c4<N){int pnxt=pi[c4];dG_m+=(I64)(q08(last_u[ord[3]],pnxt))-q08(last_u[3],pnxt);dE_m+=(I64)(q09(last_u[ord[3]],pnxt))-q09(last_u[3],pnxt);}DB new_pts=q00(q03+dG_m,q04+dE_m,q02+dCost);
if(q2e&&new_pts<=q2f+1e-13)return false;int blk_nodes[96];int cur_p=c0,out_idx=0;for(int idx=0;idx<4;++idx){int bi=ord[idx];for(int k=b[bi];k<b[bi+1];++k){
int u=pi[k];if(cur_p<q3c[u]||cur_p>q3d[u])return false;blk_nodes[out_idx++]=u;cur_p++;}}Bitset512 later_bs;later_bs.clear();for(int i=span-1;i>=0;--i){
int u=blk_nodes[i];if(q3f[u].q49(later_bs))return false;later_bs.set(u);}for(int i=0;i<span;++i)pi[c0+i]=blk_nodes[i];q2a(c0,c4-1);q03+=dG_m;q04+=dE_m;
q02+=dCost;for(int k=c0;k<c4;++k)q07(pi[k]);q06();return true;}inline I64 q20(int i,int j)const{int u=pi[i];I64 dp=0;
if(j>i){if(i>0)dp+=(I64)(q4f(pi[i-1],pi[i+1]))-q4f(pi[i-1],u);
dp+=(I64)(q4f(pi[j],u))-q4f(u,pi[i+1]);if(j+1<N)dp+=(I64)(q4f(u,pi[j+1]))-q4f(pi[j],pi[j+1]);}else{dp-=q4f(pi[i-1],u);if(i+1<N)dp+=(I64)(q4f(pi[i-1],pi[i+1]))-q4f(u,pi[i+1]);
if(j>0)dp+=(I64)(q4f(pi[j-1],u))-q4f(pi[j-1],pi[j]);dp+=q4f(u,pi[j]);}return dp;}bool q1f(int i,DB q53=0.0){int u=pi[i];I64 best_dG=0,best_dE=0;I128 best_dC=0;
int best_j=-1;DB base_obj=(q53>0.0)?q01(q03,q04,q02,0.0):q00(q03,q04,q02);DB best_val=base_obj;int lo=max(q3c[u],q2c[u]+1);int hi=min(q3d[u],q2b[u]-1);
for(int j=i+1;j<=hi;++j){if(j-1<q3c[pi[j]])break;I64 dG,dE;I128 dC;q21(i,j,dG,dE,dC);if(q02+dC<=B){DB val=(q53>0.0)?(q01(q03+dG,q04+dE,q02+dC,0.0)-q53*(DB)(q20(i,j))):q00(q03+dG,q04+dE,q02+dC);
if(val>best_val+1e-13){best_val=val;best_j=j;best_dG=dG;best_dE=dE;best_dC=dC;}}}for(int j=i-1;j>=lo;--j){if(j+1>q3d[pi[j]])break;I64 dG,dE;I128 dC;q21(i,j,dG,dE,dC);
if(q02+dC<=B){DB val=(q53>0.0)?(q01(q03+dG,q04+dE,q02+dC,0.0)-q53*(DB)(q20(i,j))):q00(q03+dG,q04+dE,q02+dC);if(val>best_val+1e-13){best_val=val;best_j=j;
best_dG=dG;best_dE=dE;best_dC=dC;}}}if(best_j!=-1){q22(i,best_j,best_dG,best_dE,best_dC);q06();return true;}return false;}void q1e(int max_passes=2,DB q53=0.0){
for(int pass=0;pass<max_passes&&timer.q4d()>0.05;++pass){bool any=false;for(int i=0;i<N&&timer.q4d()>0.05;++i){if(q1f(i,q53))any=true;}if(!any)break;}
}void q0f(int L,int max_passes=1){if(N<=L)return;for(int pass=0;pass<max_passes&&timer.q4d()>0.04;++pass){bool any=false;for(int i=0;i+L<=N&&timer.q4d()>0.04;++i){
DB base_pts=q00(q03,q04,q02);
int best_j=-1;DB best_p=base_pts+1e-13;I64 best_dG=0,best_dE=0;I128 best_dC=0;int lo=max(0,i-60),hi=min(N-L,i+60);for(int j=lo;j<=hi;++j){
if(j==i||!q0e(i,L,j))continue;I64 dG=0,dE=0;I128 dC=0;q0c(i,L,j,dG,dE,dC);if(q02+dC>B)continue;DB p=q00(q03+dG,q04+dE,q02+dC);if(p>best_p){best_p=p;best_j=j;
best_dG=dG;best_dE=dE;best_dC=dC;}}if(best_j!=-1){q0d(i,L,best_j,best_dG,best_dE,best_dC);any=true;}}if(!any)break;}q06();}inline I64 q0b(int i,int L,int j)const{
int first_u=pi[i],last_u=pi[i+L-1];I64 dp=0;if(j>i){int end_k=j+L-1;if(i>0)dp+=(I64)(q4f(pi[i-1],pi[i+L]))-q4f(pi[i-1],first_u);dp-=q4f(last_u,pi[i+L]);
dp+=q4f(pi[end_k],first_u);if(end_k+1<N){dp+=(I64)(q4f(last_u,pi[end_k+1]))-q4f(pi[end_k],pi[end_k+1]);}}else{dp-=q4f(pi[i-1],first_u);if(i+L<N)dp+=(I64)(q4f(pi[i-1],pi[i+L]))-q4f(last_u,pi[i+L]);
if(j>0)dp+=(I64)(q4f(pi[j-1],first_u))-q4f(pi[j-1],pi[j]);dp+=q4f(last_u,pi[j]);}return dp;}void q0a(int max_L=20,int max_passes=2,DB q53=0.0){if(N<3)return;
for(int pass=0;pass<max_passes&&timer.q4d()>0.05;++pass){bool any=false;for(int i=0;i<N&&timer.q4d()>0.05;++i){DB cur_val=(q53>0.0)?q01(q03,q04,q02,0.0):q00(q03,q04,q02);
int best_L=-1,best_j=-1;I64 best_dG=0,best_dE=0;I128 best_dC=0;Bitset512 B_bs;B_bs.clear();int max_shift_r=N,max_shift_l=N;int lim_L=min(max_L,N-i);for(int L=1;L<=lim_L;++L){
int u_end=pi[i+L-1];B_bs.set(u_end);max_shift_r=min(max_shift_r,q3d[u_end]-(i+L-1));max_shift_l=min(max_shift_l,(i+L-1)-q3c[u_end]);if(max_shift_r<=0&&max_shift_l<=0)break;
if(max_shift_r>0){int max_p=min(N-1,i+L+min(80,max_shift_r)-1);
for(int p=i+L;p<=max_p;++p){int w=pi[p];if(p-L<q3c[w]||q3f[w].q49(B_bs))break;int target_j=p-L+1;
I64 dG=0,dE=0;I128 dC=0;q0c(i,L,target_j,dG,dE,dC);if(q02<=B){if(q02+dC>B)continue;}else if(dC>=0){continue;}DB nval=(q53>0.0)?(q01(q03+dG,q04+dE,q02+dC,0.0)-q53*(DB)(q0b(i,L,target_j))):q00(q03+dG,q04+dE,q02+dC);
if(nval>cur_val+1e-13){cur_val=nval;best_L=L;best_j=target_j;best_dG=dG;best_dE=dE;best_dC=dC;}}}if(max_shift_l>0){int min_p=max(0,i-min(80,max_shift_l));
for(int p=i-1;p>=min_p;--p){int w=pi[p];if(p+L>q3d[w]||q3e[w].q49(B_bs))break;I64 dG=0,dE=0;I128 dC=0;q0c(i,L,p,dG,dE,dC);if(q02<=B){if(q02+dC>B)continue;
}else if(dC>=0){continue;}DB nval=(q53>0.0)?(q01(q03+dG,q04+dE,q02+dC,0.0)-q53*(DB)(q0b(i,L,p))):q00(q03+dG,q04+dE,q02+dC);if(nval>cur_val+1e-13){cur_val=nval;
best_L=L;best_j=p;best_dG=dG;best_dE=dE;best_dC=dC;}}}}if(best_L!=-1){q0d(i,best_L,best_j,best_dG,best_dE,best_dC);q06();any=true;}}if(!any)break;}}void q1d(int max_passes=2,DB q53=0.0){
int max_blk=min((q53>0.0)?14:24,N/2);if(max_blk<1)return;for(int pass=0;pass<max_passes&&timer.q4d()>0.08;++pass){bool any=false;for(int i=0;i+2<=N&&timer.q4d()>0.08;++i){
DB cur_val=(q53>0.0)?q01(q03,q04,q02,0.0):q00(q03,q04,q02);int best_m=-1,best_j=-1;I64 best_dG=0,best_dE=0;I128 best_dC=0;int max_m=min(N-1,i+max_blk);
for(int m=i+1;m<=max_m;++m){int L1=m-i;int max_L2=min(max_blk,N-m);for(int k=i;k<m;++k){max_L2=min(max_L2,q3d[pi[k]]-k);}if(max_L2<1)continue;Bitset512 B_bs;
B_bs.clear();for(int k=i;k<m;++k)B_bs.set(pi[k]);int uB_first=pi[i],uB_last=pi[m-1];
I128 O_B=P_O[m]-P_O[i],pin_B=P_pin[m]-P_pin[i];for(int L2=1;L2<=max_L2;++L2){
int j=m+L2;int w=pi[j-1];if(j-1-L1<q3c[w])break;if(q3f[w].q49(B_bs))break;I128 O_C=P_O[j]-P_O[m],pin_C=P_pin[j]-P_pin[m];I128 dC=pin_B*O_C-pin_C*O_B;if(q02+dC>B)continue;
int uC_first=pi[m],uC_last=w;I64 dG=0,dE=0,dPen=0;if(i>0){dG+=(I64)(q08(pi[i-1],uC_first))-q08(pi[i-1],uB_first);dE+=(I64)(q09(pi[i-1],uC_first))-q09(pi[i-1],uB_first);
if(q53>0.0)dPen+=(I64)(q4f(pi[i-1],uC_first))-q4f(pi[i-1],uB_first);}dG+=(I64)(q08(uC_last,uB_first))-q08(uB_last,uC_first);dE+=(I64)(q09(uC_last,uB_first))-q09(uB_last,uC_first);
if(q53>0.0)dPen+=(I64)(q4f(uC_last,uB_first))-q4f(uB_last,uC_first);if(j<N){dG+=(I64)(q08(uB_last,pi[j]))-q08(uC_last,pi[j]);dE+=(I64)(q09(uB_last,pi[j]))-q09(uC_last,pi[j]);
if(q53>0.0)dPen+=(I64)(q4f(uB_last,pi[j]))-q4f(uC_last,pi[j]);}DB nval=(q53>0.0)?(q01(q03+dG,q04+dE,q02+dC,0.0)-q53*(DB)(dPen)):q00(q03+dG,q04+dE,q02+dC);
if(nval>cur_val+1e-13){cur_val=nval;best_m=m;best_j=j;best_dG=dG;best_dE=dE;best_dC=dC;}}}if(best_m!=-1){int L1=best_m-i;int L2=best_j-best_m;VEC<int>tmp(pi.begin()+i,pi.begin()+best_m);
for(int k=0;k<L2;++k)pi[i+k]=pi[best_m+k];for(int k=0;k<L1;++k)pi[i+L2+k]=tmp[k];q2a(i,best_j-1);q03+=best_dG;q04+=best_dE;q02+=best_dC;for(int k=i;k<best_j;++k)q07(pi[k]);
q06();any=true;}}if(!any)break;}}void q1a(DB deadline_sec){if(N<6)return;VEC<int>saved_pi;for(int pass=0;pass<2&&timer.q4e()<deadline_sec;++pass){bool any=false;
for(int i=0;i<N&&timer.q4e()<deadline_sec;++i){int u=pi[i];
DB base_pts=q00(q03,q04,q02);int targets[6];int nt=0;for(int t=0;t<min(3,(int)(q36[u].size()));++t){
int pv=pos[q36[u][t]];int j=(pv>i)?pv-1:pv;if(j>=0&&j<N&&j!=i)targets[nt++]=j;}for(int t=0;t<min(3,(int)(q37[u].size()));++t){int pv=pos[q37[u][t]];int j=(pv<i)?pv+1:pv;
if(j>=0&&j<N&&j!=i)targets[nt++]=j;}for(int ti=0;ti<nt;++ti){int j=targets[ti];if(!q23(i,j))continue;saved_pi=pi;I64 sG=q03,sE=q04;I128 sC=q02;I64 dG,dE;
I128 dC;q21(i,j,dG,dE,dC);q22(i,j,dG,dE,dC);bool improved=(q02<=B&&q00(q03,q04,q02)>base_pts+1e-13);if(!improved){int cand_pos[2]={j-1,j+1};for(int cp:cand_pos){
if(cp>=0&&cp<N&&q1f(cp)){if(q02<=B&&q00(q03,q04,q02)>base_pts+1e-13){improved=true;break;}}}}if(improved){q06();any=true;break;}else{pi=std::move(saved_pi);
q05();q03=sG;q04=sE;q02=sC;}}}if(!any)break;}}bool q12(const VEC<int>&slots){int K=(int)(slots.size());if(K<2||K>18)return false;for(int a=0;a+1<K;++a){
if(slots[a+1]-slots[a]<2)return false;}int sub[18];for(int a=0;a<K;++a)sub[a]=pi[slots[a]];VEC<uint8_t>is_slot(N,0);for(int a=0;a<K;++a)is_slot[slots[a]]=1;
I128 q57[18];I128 q58[18];I128 acc_O=0;for(int p=0,a=0;p<N;++p){if(is_slot[p]){q57[a++]=acc_O;}else{acc_O+=O[pi[p]];}}I128 acc_pin=0;for(int p=N-1,a=K-1;p>=0;--p){
if(is_slot[p]){q58[a--]=acc_pin;}else{acc_pin+=pin[pi[p]];}}I128 scat_old_cost=0;{I128 pref_sub_O=0;for(int s=0;s<K;++s){int u=sub[s];I128 ctx=L0+q57[s]+pref_sub_O;
scat_old_cost+=(I128)(pin[u])*ctx+(I128)(pout[u])*O[u]+(I128)(O[u])*q58[s];pref_sub_O+=O[u];}}I128 scat_budget=(I128)(B)-(q02-scat_old_cost);
uint32_t prereq[18]={
0},postreq[18]={0};for(int a=0;a<K;++a){for(int b=0;b<K;++b){if(a!=b&&q3e[sub[a]].test(sub[b])){prereq[b]|=(1U<<a);postreq[a]|=(1U<<b);}}}uint32_t slot_ok[18]={
0};for(int i=0;i<K;++i){int u=sub[i];int min_p=q3c[u],max_p=q3d[u];for(int p=0;p<N;++p){if(is_slot[p])continue;int w=pi[p];if(q3e[w].test(u))min_p=max(min_p,p+1);
if(q3e[u].test(w))max_p=min(max_p,p-1);}int c_anc=__builtin_popcount(prereq[i]);int c_desc=__builtin_popcount(postreq[i]);int lo_s=c_anc,hi_s=K-1-c_desc;
for(int a=lo_s;a<=hi_s;++a){if(slots[a]>=min_p&&slots[a]<=max_p)slot_ok[i]|=(1U<<a);}if(slot_ok[i]==0)return false;}uint32_t q5a[18]={0};uint32_t q59[18]={
0};for(int s=0;s<K;++s){for(int i=0;i<K;++i){if(slot_ok[i]&(1U<<s))q5a[s]|=(1U<<i);if((slot_ok[i]>>(s+1))==0)q59[s]|=(1U<<i);}if(q5a[s]==0)return false;
}const int FULL=(1<<K)-1;q33.assign(1<<K,0);for(int m=1;m<=FULL;++m){int lsb=m&-m;int idx=__builtin_ctz(lsb);q33[m]=q33[m^lsb]+O[sub[idx]];}DB wG=(U_val>0.0)?(0.001/max(1e-6,(DB)(Q_sum_m+q03)*0.001)):0.0;
DB wE=0.002*0.001;DB wC_base=1.0/(DB)(B);VEC<I128>scat_cost(1<<K,0);auto run_scat=[&](DB c_mult,bool cap_budget,int out_u[18],I128&out_sc)->bool{DB wC=wC_base*c_mult;
q34.assign(1<<K,-1e30);q35.assign(1<<K,-1);q34[0]=0.0;scat_cost[0]=0;for(int m=0;m<FULL;++m){DB cur_v=q34[m];if(cur_v<-1e25)continue;I128 cur_c=scat_cost[m];
int step=__builtin_popcount((unsigned)(m));if(step>0&&((uint32_t)(m)&q59[step-1])!=q59[step-1]){continue;}int p=slots[step];int prev_u=(p>0)?pi[p-1]:-1;
int next_u=(p+1<N)?pi[p+1]:-1;
I128 ctx=L0+q57[step]+q33[m];uint32_t cand=q5a[step]&~(uint32_t)(m);while(cand){int nxt=__builtin_ctz(cand);cand&=(cand-1);
if(((uint32_t)(m)&prereq[nxt])!=prereq[nxt])continue;int u=sub[nxt];I128 c=(I128)(pin[u])*ctx+(I128)(pout[u])*O[u]+(I128)(O[u])*q58[step];I128 nc=cur_c+c;
if(cap_budget&&nc>scat_budget)continue;DB g=0.0,e=0.0;if(prev_u>=0){g+=(DB)(q08(prev_u,u));e+=(DB)(q09(prev_u,u));}if(next_u>=0){g+=(DB)(q08(u,next_u));
e+=(DB)(q09(u,next_u));}DB val=cur_v+wG*g-wE*e-wC*(DB)(c);int nm=m|(1<<nxt);if(val>q34[nm]){q34[nm]=val;scat_cost[nm]=nc;q35[nm]=(int8_t)(nxt);}}}if(q34[FULL]<-1e25)return false;
out_sc=scat_cost[FULL];int m=FULL;for(int s=K-1;s>=0;--s){int idx=q35[m];out_u[s]=sub[idx];m^=(1<<idx);}return true;};int assign_u[18];I128 sc_cost=0;
bool found=run_scat(1.0,false,assign_u,sc_cost);if(!found)return false;DB old_pts=q00(q03,q04,q02);int best_assign[18];DB best_new_pts=old_pts;bool have_cand=false;
auto try_eval=[&](const int cand_u[18]){bool same=true;for(int s=0;s<K;++s){if(pi[slots[s]]!=cand_u[s]){same=false;break;}}if(same)return;I64 dG=0,dE=0;
I128 nc=q02-scat_old_cost;I128 pref_sub_O=0;for(int s=0;s<K;++s){int u_old=sub[s],u_new=cand_u[s];int p=slots[s];if(p>0){dG+=(I64)(q08(pi[p-1],u_new))-q08(pi[p-1],u_old);
dE+=(I64)(q09(pi[p-1],u_new))-q09(pi[p-1],u_old);}if(p+1<N){dG+=(I64)(q08(u_new,pi[p+1]))-q08(u_old,pi[p+1]);dE+=(I64)(q09(u_new,pi[p+1]))-q09(u_old,pi[p+1]);
}I128 ctx=L0+q57[s]+pref_sub_O;nc+=(I128)(pin[u_new])*ctx+(I128)(pout[u_new])*O[u_new]+(I128)(O[u_new])*q58[s];
pref_sub_O+=O[u_new];}if(nc<=B){DB npts=q00(q03+dG,q04+dE,nc);
if(npts>best_new_pts+1e-13){best_new_pts=npts;for(int s=0;s<K;++s)best_assign[s]=cand_u[s];have_cand=true;}}};if(sc_cost<=scat_budget){try_eval(assign_u);
}else{static const DB mults[]={1.5,4.0,16.0,1024.0};for(DB cm:mults){if(run_scat(cm,true,assign_u,sc_cost)){try_eval(assign_u);}}}if(!have_cand)return false;
for(int s=0;s<K;++s)pi[slots[s]]=best_assign[s];q05();q06();return true;}void q13(DB deadline_sec){if(N<6)return;int K=min(16,(N+1)/2);if(K<3)return;VEC<int>slots;
slots.reserve(K);for(int round=0;round<48&&timer.q4e()<deadline_sec;++round){slots.clear();int band_w=min(N,rng.q4b(50,80));int band_l=(N>band_w)?rng.q4b(0,N-band_w):0;
int band_r=band_l+band_w-1;VEC<uint8_t>blocked(N,0);if(round%3==0){DB wG=(U_val>0.0)?(0.001/max(1e-6,(DB)(Q_sum_m+q03)*0.001)):0.0;DB wE=0.002*0.001;DB jit=50.0*wG+1e-6;
VEC<pair<DB,int>>cand;cand.reserve(band_w);for(int p=band_l;p<=band_r;++p){DB g=0.0;if(p>0)g+=wG*q08(pi[p-1],pi[p])-wE*q09(pi[p-1],pi[p]);if(p+1<N)g+=wG*q08(pi[p],pi[p+1])-wE*q09(pi[p],pi[p+1]);
cand.push_back({g+jit*rng.q4a(),p});}sort(cand.begin(),cand.end());for(const auto&pr:cand){int p=pr.second;if(!blocked[p]){slots.push_back(p);blocked[p]=1;
if(p>0)blocked[p-1]=1;if(p+1<N)blocked[p+1]=1;if((int)(slots.size())==K)break;}}}else{int tries=0;while((int)(slots.size())<K&&tries<256){tries++;int p=rng.q4b(band_l,band_r);
if(!blocked[p]){slots.push_back(p);blocked[p]=1;if(p>0)blocked[p-1]=1;if(p+1<N)blocked[p+1]=1;}}}if((int)(slots.size())>=3){sort(slots.begin(),slots.end());

q12(slots);}}}inline I128 q46(int a,int b)const{if(q3f[b].test(a))return(I128)(pin[b])*O[a];if(q3f[a].test(b))return(I128)(pin[a])*O[b];I128 c1=(I128)(pin[b])*O[a];
I128 c2=(I128)(pin[a])*O[b];return min(c1,c2);}void q11(int K_rem){if(N<10||K_rem<2)return;K_rem=min(K_rem,N/3);VEC<uint8_t>removed(N,0);int rem_cnt=0;
while(rem_cnt<K_rem){int u=pi[rng.q4b(0,N-1)];if(!removed[u]){removed[u]=1;rem_cnt++;}}VEC<int>rem_ordered;rem_ordered.reserve(K_rem);for(int u:q2d){if(removed[u])rem_ordered.push_back(u);
}VEC<int>base;base.reserve(N);for(int u:pi){if(!removed[u])base.push_back(u);}int K_tot=(int)(rem_ordered.size());I128 cur_base_cost=0;{I128 ctx=L0;for(int w:base){
cur_base_cost+=(I128)(pin[w])*ctx+(I128)(pout[w])*O[w];ctx+=O[w];}}VEC<I128>pair_lb_from(K_tot+1,0);for(int i=K_tot-1;i>=0;--i){I128 add=0;for(int j=i+1;j<K_tot;++j)add+=q46(rem_ordered[i],rem_ordered[j]);
pair_lb_from[i]=pair_lb_from[i+1]+add;}DB wG=(U_val>0.0)?(0.001/max(1e-6,(DB)(Q_sum_m+q03)*0.001)):0.0;DB wE=0.002*0.001;DB wC=1.0/(DB)(B);VEC<I128>prefO,prefPin;
for(int idx=0;idx<K_tot;++idx){int u=rem_ordered[idx];int sz=(int)(base.size());int rem_left=K_tot-1-idx;prefO.assign(sz+1,0);prefPin.assign(sz+1,0);for(int k=0;k<sz;++k){
prefO[k+1]=prefO[k]+O[base[k]];prefPin[k+1]=prefPin[k]+pin[base[k]];}int earliest_p=sz;while(earliest_p>0&&earliest_p<=q3d[base[earliest_p-1]])earliest_p--;
int latest_p=sz;for(int k=0;k<sz;++k){if(k+rem_left<q3c[base[k]]){latest_p=k;break;}}I128 rem_other_lb=0;for(int j=idx+1;j<K_tot;++j){int v=rem_ordered[j];

int mn_v=earliest_p,mx_v=latest_p;for(int k=0;k<sz;++k){int w=base[k];if(q3f[v].test(w))mn_v=max(mn_v,k+1);if(q3e[v].test(w))mx_v=min(mx_v,k);}mn_v=max(mn_v,q3c[v]-rem_left);
mx_v=min(mx_v,q3d[v]);I128 mdc=-1;for(int q=mn_v;q<=mx_v;++q){I128 dc=(I128)(pin[v])*(L0+prefO[q])+(I128)(pout[v])*O[v]+(I128)(O[v])*(prefPin[sz]-prefPin[q]);
if(mdc<0||dc<mdc)mdc=dc;}if(mdc>0)rem_other_lb+=mdc;}int desc_rem_u=0;for(int j=idx+1;j<K_tot;++j){if(q3e[u].test(rem_ordered[j]))desc_rem_u++;}int min_p=max(earliest_p,q3c[u]-(rem_left-desc_rem_u));
int max_p=min(latest_p,q3d[u]);for(int k=0;k<sz;++k){int w=base[k];if(q3f[u].test(w))min_p=max(min_p,k+1);if(q3e[u].test(w))max_p=min(max_p,k);}int best_feas_p=-1,best_fb_p=-1;
DB best_feas_sc=-1e30;I128 best_feas_dC=0,best_fb_dC=0,best_fb_lb=0;for(int p=min_p;p<=max_p;++p){DB dG=0.0,dE=0.0;if(p>0){dG+=q08(base[p-1],u);dE+=q09(base[p-1],u);
}if(p<sz){dG+=q08(u,base[p]);dE+=q09(u,base[p]);}if(p>0&&p<sz){dG-=q08(base[p-1],base[p]);dE-=q09(base[p-1],base[p]);}I128 ctx=L0+prefO[p];I128 dC=(I128)(pin[u])*ctx+(I128)(pout[u])*O[u]+(I128)(O[u])*(prefPin[sz]-prefPin[p]);
I128 lb_tot=cur_base_cost+dC+rem_other_lb+pair_lb_from[idx];DB sc=wG*dG-wE*dE-wC*(DB)(dC);if(lb_tot<=B){if(sc>best_feas_sc){best_feas_sc=sc;best_feas_p=p;
best_feas_dC=dC;}}if(best_fb_p==-1||lb_tot<best_fb_lb){best_fb_lb=lb_tot;best_fb_p=p;best_fb_dC=dC;}}int chosen_p=(best_feas_p!=-1)?best_feas_p:best_fb_p;
if(chosen_p==-1)return;cur_base_cost+=(best_feas_p!=-1)?best_feas_dC:best_fb_dC;base.insert(base.begin()+chosen_p,u);
}for(int k=0;k<N;++k){if(k<q3c[base[k]]||k>q3d[base[k]])return;
}I128 nc=0;I64 ng=0,ne=0;q48(base,nc,ng,ne);if(nc<=B){DB old_pts=q00(q03,q04,q02);DB new_pts=q00(ng,ne,nc);if(new_pts>old_pts+1e-13){pi=std::move(base);
q05();q06();}}}bool q10(int K_rem,int mode){if(N<12||K_rem<4)return false;K_rem=min(K_rem,N/3);if(K_rem<4)return false;VEC<uint8_t>removed(N,0);VEC<int>rem_nodes;
rem_nodes.reserve(K_rem);DB wG=(U_val>0.0)?(0.001/max(1e-6,(DB)(Q_sum_m+q03)*0.001)):0.0;DB wE=0.002*0.001;DB wC=1.0/(DB)(B);auto node_badness=[&](int p)->DB{
int u=pi[p];DB b=0.0;if(p>0){int pr=pi[p-1];b-=wG*q08(pr,u)-wE*q09(pr,u);if(pin[u]*O[pr]>pin[pr]*O[u]){b+=wC*(DB)((I128)(pin[u])*O[pr]-(I128)(pin[pr])*O[u]);
}}if(p+1<N){int nx=pi[p+1];b-=wG*q08(u,nx)-wE*q09(u,nx);if(pin[nx]*O[u]>pin[u]*O[nx]){b+=wC*(DB)((I128)(pin[nx])*O[u]-(I128)(pin[u])*O[nx]);}}return b;
};if(mode==1&&N>=20){int blk=max(3,K_rem/2);VEC<pair<DB,int>>cands;cands.reserve(N);for(int p=0;p<N;++p)cands.push_back({node_badness(p)*(0.6+0.8*rng.q4a()),p});
sort(cands.rbegin(),cands.rend());int blocks_taken=0;for(const auto&pr:cands){int c=pr.second;int l=max(0,c-blk/2),r=min(N-1,l+blk-1);l=max(0,r-blk+1);
bool overlap=false;for(int k=l;k<=r;++k)if(removed[pi[k]]){overlap=true;break;}if(overlap)continue;for(int k=l;k<=r&&(int)(rem_nodes.size())<K_rem;++k){
removed[pi[k]]=1;rem_nodes.push_back(pi[k]);}if(++blocks_taken>=2||(int)(rem_nodes.size())>=K_rem)break;}}else{VEC<pair<DB,int>>cands;cands.reserve(N);
for(int p=0;p<N;++p)cands.push_back({node_badness(p)+0.002*rng.q4a(),pi[p]});
sort(cands.rbegin(),cands.rend());for(int i=0;i<min(K_rem,N);++i){int u=cands[i].second;
if(!removed[u]){removed[u]=1;rem_nodes.push_back(u);}}}if((int)(rem_nodes.size())<4)return false;VEC<int>base;base.reserve(N);for(int u:pi)if(!removed[u])base.push_back(u);
VEC<int>rem=std::move(rem_nodes);int K_tot=(int)(rem.size());I128 cur_base_cost=0;{I128 ctx=L0;for(int w:base){cur_base_cost+=(I128)(pin[w])*ctx+(I128)(pout[w])*O[w];
ctx+=O[w];}}VEC<I128>prefO,prefPin;VEC<int>r_min_p,r_max_p;VEC<I128>r_min_dC;for(int step=0;step<K_tot;++step){int sz=(int)(base.size());int rem_sz=(int)(rem.size());
int rem_left=K_tot-1-step;prefO.assign(sz+1,0);prefPin.assign(sz+1,0);for(int k=0;k<sz;++k){prefO[k+1]=prefO[k]+O[base[k]];prefPin[k+1]=prefPin[k]+pin[base[k]];
}int earliest_p=sz;while(earliest_p>0&&earliest_p<=q3d[base[earliest_p-1]])earliest_p--;int latest_p=sz;for(int k=0;k<sz;++k){if(k+rem_left<q3c[base[k]]){
latest_p=k;break;}}r_min_p.assign(rem_sz,earliest_p);r_max_p.assign(rem_sz,latest_p);r_min_dC.assign(rem_sz,0);I128 sum_min_dC=0;I128 rem_pair_lb=0;for(int ri=0;ri<rem_sz;++ri){
int u=rem[ri];int anc_rem=0,desc_rem=0;for(int rj=0;rj<rem_sz;++rj){if(ri==rj)continue;int v=rem[rj];if(q3f[u].test(v))anc_rem++;if(q3e[u].test(v))desc_rem++;
if(ri<rj)rem_pair_lb+=q46(u,v);}int mn_p=max(earliest_p,q3c[u]-(rem_left-desc_rem));int mx_p=min(latest_p,q3d[u]-anc_rem);for(int k=0;k<sz;++k){int w=base[k];
if(q3f[u].test(w))mn_p=max(mn_p,k+1);if(q3e[u].test(w))mx_p=min(mx_p,k);}r_min_p[ri]=mn_p;r_max_p[ri]=mx_p;
}for(int it=0;it<2;++it){for(int ri=0;ri<rem_sz;++ri){
int u=rem[ri];for(int rj=0;rj<rem_sz;++rj){if(ri==rj)continue;int v=rem[rj];if(q3f[u].test(v))r_min_p[ri]=max(r_min_p[ri],r_min_p[rj]);if(q3e[u].test(v))r_max_p[ri]=min(r_max_p[ri],r_max_p[rj]);
}}}for(int ri=0;ri<rem_sz;++ri){int u=rem[ri];I128 mdc=-1;for(int p=r_min_p[ri];p<=r_max_p[ri];++p){I128 dc=(I128)(pin[u])*(L0+prefO[p])+(I128)(pout[u])*O[u]+(I128)(O[u])*(prefPin[sz]-prefPin[p]);
if(mdc<0||dc<mdc)mdc=dc;}r_min_dC[ri]=(mdc>=0)?mdc:0;sum_min_dC+=r_min_dC[ri];}int chosen_idx=-1,chosen_pos=-1;I128 chosen_dC=0;DB best_regret=-1e30;for(int ri=0;ri<rem_sz;++ri){
int u=rem[ri];if(r_min_p[ri]>r_max_p[ri])return false;I128 other_min_dC=sum_min_dC-r_min_dC[ri];DB best1=-1e30,best2=-1e30;int best_p=-1;I128 best_p_dC=0;
DB fb1=-1e30,fb2=-1e30;int fb_p=-1;I128 fb_p_dC=0;for(int p=r_min_p[ri];p<=r_max_p[ri];++p){DB dG=0.0,dE=0.0;if(p>0){dG+=q08(base[p-1],u);dE+=q09(base[p-1],u);
}if(p<sz){dG+=q08(u,base[p]);dE+=q09(u,base[p]);}if(p>0&&p<sz){dG-=q08(base[p-1],base[p]);dE-=q09(base[p-1],base[p]);}I128 ctx=L0+prefO[p];I128 dC=(I128)(pin[u])*ctx+(I128)(pout[u])*O[u]+(I128)(O[u])*(prefPin[sz]-prefPin[p]);
I128 lb_tot=cur_base_cost+dC+other_min_dC+rem_pair_lb;DB sc=wG*dG-wE*dE-wC*(DB)(dC);if(lb_tot<=B){if(sc>best1){best2=best1;best1=sc;best_p=p;best_p_dC=dC;
}else if(sc>best2){best2=sc;}}else{DB over=(DB)(lb_tot-B)/(DB)(B);DB fb_sc=sc-50.0*over;if(fb_sc>fb1){fb2=fb1;fb1=fb_sc;fb_p=p;fb_p_dC=dC;}else if(fb_sc>fb2){
fb2=fb_sc;}}}int use_p=(best_p!=-1)?best_p:fb_p;
if(use_p==-1)return false;DB u1=(best_p!=-1)?best1:fb1;DB u2=(best_p!=-1)?best2:fb2;I128 use_dC=(best_p!=-1)?best_p_dC:fb_p_dC;
DB reg=(u2>-1e25)?(u1-u2):1e18;if(reg>best_regret){best_regret=reg;chosen_idx=ri;chosen_pos=use_p;chosen_dC=use_dC;}}if(chosen_idx==-1)return false;int chosen_u=rem[chosen_idx];
cur_base_cost+=chosen_dC;base.insert(base.begin()+chosen_pos,chosen_u);rem.erase(rem.begin()+chosen_idx);}for(int k=0;k<N;++k){if(k<q3c[base[k]]||k>q3d[base[k]])return false;
}I128 nc=0;I64 ng=0,ne=0;q48(base,nc,ng,ne);if(nc<=B){DB old_pts=q00(q03,q04,q02);DB new_pts=q00(ng,ne,nc);if(new_pts>old_pts+1e-13){pi=std::move(base);
q05();q06();return true;}}return false;}void q1c(int cnt=3){if(N<3)return;DB wG=(U_val>0.0)?(0.001/max(1e-6,(DB)(Q_sum_m+q03)*0.001)):0.0;DB wE=0.002*0.001;
VEC<pair<DB,int>>cands;cands.reserve(N-1);for(int k=0;k+1<N;++k){int u=pi[k],v=pi[k+1];DB edge_loss=-(wG*q08(u,v)-wE*q09(u,v));DB wspt_inv=0.0;if(pin[v]*O[u]>pin[u]*O[v]){
wspt_inv=(DB)((I128)(pin[v])*O[u]-(I128)(pin[u])*O[v])/(DB)(B);}DB util=(max(0.0,edge_loss+0.001)+wspt_inv)/(1.0+(DB)(q4f(u,v)));cands.push_back({util,k});
}sort(cands.rbegin(),cands.rend());for(int i=0;i<min(cnt,(int)(cands.size()));++i){int k=cands[i].second;int idx=pi[k]*N+pi[k+1];if(pen[idx]<250)pen[idx]++;
}}void q1b(DB deadline_sec,DB q53){if(N<6)return;for(int r=0;r<10&&timer.q4e()<deadline_sec;++r){DB prev_best=q2f;q1c(2);q1e(1,q53);if(timer.q4e()<deadline_sec)q0a(12,1,q53);
if(timer.q4e()<deadline_sec)q1d(1,q53);if(timer.q4e()<deadline_sec)q1e(1,0.0);
if(timer.q4e()<deadline_sec)q0a(12,1,0.0);if(timer.q4e()<deadline_sec)q1d(1,0.0);
if(q2f>prev_best+1e-13){pi=q32;q05();}}}void q42(DB max_sec){DB deadline=timer.q4e()+max_sec;while(q02>B&&timer.q4e()<deadline){bool moved=false;for(int k=0;k+1<N;++k){
if(!q26(k))continue;I64 dG_m,dE_m;I128 dCost;q24(k,dG_m,dE_m,dCost);if(dCost<0){q25(k,dG_m,dE_m,dCost);moved=true;if(q02<=B)return;}}if(!moved&&N>=2){
int i=rng.q4b(0,N-1),j=rng.q4b(0,N-1);if(q23(i,j)){I64 dG_m,dE_m;I128 dCost;q21(i,j,dG_m,dE_m,dCost);if(dCost<=0||rng.q4a()<0.05)q22(i,j,dG_m,dE_m,dCost);
}}}}bool q14(int L,int K){if(K<2||K>12||L<0||L+K>N)return false;int sub[12];for(int i=0;i<K;++i)sub[i]=pi[L+i];int prereq[12]={0};for(int a=0;a<K;++a){
for(int b=0;b<K;++b){if(a!=b&&q50(sub[a],sub[b]))prereq[b]|=(1<<a);}}I128 T_L=L0+P_O[L];I128 win_old_cost=0;{I128 ctx=T_L;for(int i=0;i<K;++i){int u=sub[i];
win_old_cost+=(I128)(pin[u])*ctx+(I128)(pout[u])*O[u];ctx+=O[u];}}I128 win_budget=(I128)(B)-(q02-win_old_cost);const int FULL=(1<<K)-1;static I128 O_mask[4096];
O_mask[0]=0;for(int m=1;m<=FULL;++m){int lsb=m&-m;O_mask[m]=O_mask[m^lsb]+O[sub[__builtin_ctz(lsb)]];}DB wG=(U_val>0.0)?(0.001/max(1e-6,(DB)(Q_sum_m+q03)*0.001)):0.0;
DB wE=0.002*0.001;DB wC_base=1.0/(DB)(B);int prev_out=(L>0)?pi[L-1]:-1;int next_out=(L+K<N)?pi[L+K]:-1;static DB dp[4096][12];static I128 dp_cost[4096][12];
static int8_t par[4096][12];auto run_win=[&](DB c_mult,bool cap_budget,int out_ord[12],I128&out_wcost)->bool{DB wC=wC_base*c_mult;for(int m=0;m<=FULL;++m){
for(int last=0;last<K;++last){dp[m][last]=-1e30;
dp_cost[m][last]=0;par[m][last]=-1;}}for(int a=0;a<K;++a){if(prereq[a]!=0)continue;int u=sub[a];if(L<q3c[u]||L>q3d[u])continue;
I128 c=(I128)(pin[u])*T_L+(I128)(pout[u])*O[u];if(cap_budget&&c>win_budget)continue;DB g=(prev_out>=0)?(DB)(q08(prev_out,u)):0.0;DB e=(prev_out>=0)?(DB)(q09(prev_out,u)):0.0;
dp[1<<a][a]=wG*g-wE*e-wC*(DB)(c);dp_cost[1<<a][a]=c;}for(int m=1;m<FULL;++m){int step=__builtin_popcount((unsigned)(m));int pos_k=L+step;I128 ctx=T_L+O_mask[m];
for(int last=0;last<K;++last){if(!(m&(1<<last)))continue;DB cur_v=dp[m][last];if(cur_v<-1e25)continue;I128 cur_c=dp_cost[m][last];int u_last=sub[last];
for(int nxt=0;nxt<K;++nxt){if(m&(1<<nxt))continue;if((m&prereq[nxt])!=prereq[nxt])continue;int u_nxt=sub[nxt];if(pos_k<q3c[u_nxt]||pos_k>q3d[u_nxt])continue;
I128 c=(I128)(pin[u_nxt])*ctx+(I128)(pout[u_nxt])*O[u_nxt];I128 nc=cur_c+c;if(cap_budget&&nc>win_budget)continue;DB g=(DB)(q08(u_last,u_nxt));DB e=(DB)(q09(u_last,u_nxt));
int nm=m|(1<<nxt);if(nm==FULL&&next_out>=0){g+=(DB)(q08(u_nxt,next_out));e+=(DB)(q09(u_nxt,next_out));}DB val=cur_v+wG*g-wE*e-wC*(DB)(c);if(val>dp[nm][nxt]){
dp[nm][nxt]=val;dp_cost[nm][nxt]=nc;par[nm][nxt]=(int8_t)(last);}}}}int best_last=-1;DB best_val=-1e30;for(int last=0;last<K;++last){if(dp[FULL][last]>best_val){
best_val=dp[FULL][last];best_last=last;}}if(best_last==-1)return false;out_wcost=dp_cost[FULL][best_last];int m=FULL,cur=best_last;for(int s=K-1;s>=0;--s){
out_ord[s]=sub[cur];int p=par[m][cur];m^=(1<<cur);cur=p;}return true;};int order_idx[12],best_ord[12];
I128 wcost=0;if(!run_win(1.0,false,order_idx,wcost))return false;
I64 old_win_G=0,old_win_E=0;if(prev_out>=0){old_win_G+=q08(prev_out,sub[0]);old_win_E+=q09(prev_out,sub[0]);}for(int s=0;s+1<K;++s){old_win_G+=q08(sub[s],sub[s+1]);
old_win_E+=q09(sub[s],sub[s+1]);}if(next_out>=0){old_win_G+=q08(sub[K-1],next_out);old_win_E+=q09(sub[K-1],next_out);}DB old_pts=q00(q03,q04,q02);DB best_new_pts=old_pts;
bool have_cand=false;auto eval_ord=[&](const int cand_o[12],I128 wc){bool same=true;for(int s=0;s<K;++s){if(pi[L+s]!=cand_o[s]){same=false;break;}}if(same||wc>win_budget)return;
I64 ng_w=0,ne_w=0;if(prev_out>=0){ng_w+=q08(prev_out,cand_o[0]);ne_w+=q09(prev_out,cand_o[0]);}for(int s=0;s+1<K;++s){ng_w+=q08(cand_o[s],cand_o[s+1]);
ne_w+=q09(cand_o[s],cand_o[s+1]);}if(next_out>=0){ng_w+=q08(cand_o[K-1],next_out);ne_w+=q09(cand_o[K-1],next_out);}I64 new_G=q03+(ng_w-old_win_G);I64 new_E=q04+(ne_w-old_win_E);
I128 new_C=q02+(wc-win_old_cost);if(new_C<=B){DB npts=q00(new_G,new_E,new_C);if(npts>best_new_pts+1e-13){best_new_pts=npts;for(int s=0;s<K;++s)best_ord[s]=cand_o[s];
have_cand=true;}}};if(wcost<=win_budget){eval_ord(order_idx,wcost);}else{static const DB mults[]={1.5,4.0,16.0,1024.0};for(DB cm:mults){if(run_win(cm,true,order_idx,wcost)){
eval_ord(order_idx,wcost);}}}if(!have_cand)return false;for(int s=0;s<K;++s)pi[L+s]=best_ord[s];q05();q06();return true;}bool q40(DB c_mult=1.0){if(N<2||N>18)return false;
uint32_t prereq[18]={0};for(int a=0;a<N;++a){for(int b=0;b<N;++b){if(a!=b&&q50(a,b))prereq[b]|=(1U<<a);
}}const uint32_t FULL=(1U<<N)-1U;VEC<I128>O_mask(FULL+1ULL,0);
for(uint32_t m=1;m<=FULL;++m){uint32_t lsb=m&(~m+1U);O_mask[m]=O_mask[m^lsb]+O[__builtin_ctz(lsb)];}DB wG=(U_val>0.0)?(0.001/max(1e-6,(DB)(Q_sum_m+q03)*0.001)):0.0;
DB wE=0.002*0.001;DB wC=c_mult/(DB)(B);size_t tot=(size_t)(FULL+1U)*N;VEC<DB>dp(tot,-1e30);VEC<int8_t>par(tot,-1);for(int a=0;a<N;++a){if(prereq[a]!=0)continue;
if(0<q3c[a]||0>q3d[a])continue;I128 c=(I128)(pin[a])*L0+(I128)(pout[a])*O[a];dp[(size_t)(1U<<a)*N+a]=-wC*(DB)(c);}for(uint32_t m=1;m<FULL;++m){int pos_k=__builtin_popcount(m);
I128 ctx=L0+O_mask[m];size_t base=(size_t)(m)*N;for(int last=0;last<N;++last){if(!(m&(1U<<last)))continue;DB cur_v=dp[base+last];if(cur_v<-1e25)continue;
for(int nxt=0;nxt<N;++nxt){if(m&(1U<<nxt))continue;if((m&prereq[nxt])!=prereq[nxt])continue;if(pos_k<q3c[nxt]||pos_k>q3d[nxt])continue;I128 c=(I128)(pin[nxt])*ctx+(I128)(pout[nxt])*O[nxt];
DB g=(DB)(q08(last,nxt));DB e=(DB)(q09(last,nxt));DB val=cur_v+wG*g-wE*e-wC*(DB)(c);uint32_t nm=m|(1U<<nxt);size_t nidx=(size_t)(nm)*N+nxt;if(val>dp[nidx]){
dp[nidx]=val;par[nidx]=(int8_t)(last);}}}}int best_last=-1;DB best_val=-1e30;size_t full_base=(size_t)(FULL)*N;for(int last=0;last<N;++last){if(dp[full_base+last]>best_val){
best_val=dp[full_base+last];best_last=last;}}if(best_last==-1)return false;VEC<int>cand(N);uint32_t m=FULL;int cur=best_last;for(int s=N-1;s>=0;--s){cand[s]=cur;
int p=par[(size_t)(m)*N+cur];m^=(1U<<cur);cur=p;}I128 nc=0;I64 ng=0,ne=0;q48(cand,nc,ng,ne);if(nc<=B){DB npts=q00(ng,ne,nc);
if(!q2e||npts>q2f+1e-13){
pi=std::move(cand);q05();q06();return true;}}return false;}bool q15(int L,int K,int beam_w){if(K<2||K>18||L<0||L+K>N)return false;int sub[18];for(int i=0;i<K;++i)sub[i]=pi[L+i];
uint32_t prereq[18]={0};for(int a=0;a<K;++a){for(int b=0;b<K;++b){if(a!=b&&q50(sub[a],sub[b]))prereq[b]|=(1U<<a);}}I128 T_L=L0+P_O[L];I128 win_old_cost=0;
{I128 ctx=T_L;for(int i=0;i<K;++i){int u=sub[i];win_old_cost+=(I128)(pin[u])*ctx+(I128)(pout[u])*O[u];ctx+=O[u];}}I128 win_budget=(I128)(B)-(q02-win_old_cost);
DB wG=(U_val>0.0)?(0.001/max(1e-6,(DB)(Q_sum_m+q03)*0.001)):0.0;DB wE=0.002*0.001;DB wC_base=1.0/(DB)(B);int prev_out=(L>0)?pi[L-1]:-1;int next_out=(L+K<N)?pi[L+K]:-1;
struct BState{uint32_t mask;int8_t last;DB val;I128 O_sum;I128 cost;int parent;};auto run_beam=[&](DB c_mult,bool cap_budget,int out_ord[18],I128&out_wcost)->bool{
DB wC=wC_base*c_mult;VEC<VEC<BState>>layers(K);for(int a=0;a<K;++a){if(prereq[a]!=0)continue;int u=sub[a];if(L<q3c[u]||L>q3d[u])continue;I128 c=(I128)(pin[u])*T_L+(I128)(pout[u])*O[u];
if(cap_budget&&c>win_budget)continue;DB g=(prev_out>=0)?(DB)(q08(prev_out,u)):0.0;DB e=(prev_out>=0)?(DB)(q09(prev_out,u)):0.0;layers[0].push_back({1U<<a,(int8_t)(a),wG*g-wE*e-wC*(DB)(c),O[u],c,-1});
}if(layers[0].empty())return false;uint32_t FULL=(1U<<K)-1U;for(int step=1;step<K;++step){int pos_k=L+step;const auto&cur_l=layers[step-1];auto&nxt_l=layers[step];
nxt_l.reserve(min(beam_w*K,2048));for(int p_idx=0;p_idx<(int)(cur_l.size());++p_idx){const auto&st=cur_l[p_idx];
int u_last=sub[st.last];I128 ctx=T_L+st.O_sum;
for(int nxt=0;nxt<K;++nxt){if(st.mask&(1U<<nxt))continue;if((st.mask&prereq[nxt])!=prereq[nxt])continue;int u_nxt=sub[nxt];if(pos_k<q3c[u_nxt]||pos_k>q3d[u_nxt])continue;
I128 c=(I128)(pin[u_nxt])*ctx+(I128)(pout[u_nxt])*O[u_nxt];I128 nc=st.cost+c;if(cap_budget&&nc>win_budget)continue;DB g=(DB)(q08(u_last,u_nxt));DB e=(DB)(q09(u_last,u_nxt));
uint32_t nm=st.mask|(1U<<nxt);if(nm==FULL&&next_out>=0){g+=(DB)(q08(u_nxt,next_out));e+=(DB)(q09(u_nxt,next_out));}nxt_l.push_back({nm,(int8_t)(nxt),st.val+wG*g-wE*e-wC*(DB)(c),st.O_sum+O[u_nxt],nc,p_idx});
}}if(nxt_l.empty())return false;sort(nxt_l.begin(),nxt_l.end(),[](const BState&a,const BState&b){if(a.mask!=b.mask)return a.mask<b.mask;if(a.last!=b.last)return a.last<b.last;return a.val>b.val;});
int w_idx=0;for(int r_idx=0;r_idx<(int)(nxt_l.size());++r_idx){if(w_idx==0||nxt_l[r_idx].mask!=nxt_l[w_idx-1].mask||nxt_l[r_idx].last!=nxt_l[w_idx-1].last){
nxt_l[w_idx++]=nxt_l[r_idx];}}nxt_l.resize(w_idx);if((int)(nxt_l.size())>beam_w){nth_element(nxt_l.begin(),nxt_l.begin()+beam_w,nxt_l.end(),[](const BState&a,const BState&b){return a.val>b.val;});
nxt_l.resize(beam_w);}}int best_idx=0;for(int i=1;i<(int)(layers[K-1].size());++i){if(layers[K-1][i].val>layers[K-1][best_idx].val)best_idx=i;}out_wcost=layers[K-1][best_idx].cost;
int cur=best_idx;for(int s=K-1;s>=0;--s){out_ord[s]=sub[layers[s][cur].last];cur=layers[s][cur].parent;}return true;};int order_idx[18],best_ord[18];I128 wcost=0;
if(!run_beam(1.0,false,order_idx,wcost))return false;
I64 old_win_G=0,old_win_E=0;if(prev_out>=0){old_win_G+=q08(prev_out,sub[0]);old_win_E+=q09(prev_out,sub[0]);
}for(int s=0;s+1<K;++s){old_win_G+=q08(sub[s],sub[s+1]);old_win_E+=q09(sub[s],sub[s+1]);}if(next_out>=0){old_win_G+=q08(sub[K-1],next_out);old_win_E+=q09(sub[K-1],next_out);
}DB old_pts=q00(q03,q04,q02);DB best_new_pts=old_pts;bool have_cand=false;auto eval_ord=[&](const int cand_o[18],I128 wc){bool same=true;for(int s=0;s<K;++s){
if(pi[L+s]!=cand_o[s]){same=false;break;}}if(same||wc>win_budget)return;I64 ng_w=0,ne_w=0;if(prev_out>=0){ng_w+=q08(prev_out,cand_o[0]);ne_w+=q09(prev_out,cand_o[0]);
}for(int s=0;s+1<K;++s){ng_w+=q08(cand_o[s],cand_o[s+1]);ne_w+=q09(cand_o[s],cand_o[s+1]);}if(next_out>=0){ng_w+=q08(cand_o[K-1],next_out);ne_w+=q09(cand_o[K-1],next_out);
}I64 new_G=q03+(ng_w-old_win_G);I64 new_E=q04+(ne_w-old_win_E);I128 new_C=q02+(wc-win_old_cost);if(new_C<=B){DB npts=q00(new_G,new_E,new_C);if(npts>best_new_pts+1e-13){
best_new_pts=npts;for(int s=0;s<K;++s)best_ord[s]=cand_o[s];have_cand=true;}}};if(wcost<=win_budget){eval_ord(order_idx,wcost);}else{static const DB mults[]={
1.5,4.0,16.0,1024.0};for(DB cm:mults){if(run_beam(cm,true,order_idx,wcost)){eval_ord(order_idx,wcost);}}}if(!have_cand)return false;for(int s=0;s<K;++s)pi[L+s]=best_ord[s];
q05();q06();return true;}void q45(int max_passes=4){for(int pass=0;pass<max_passes&&timer.q4d()>0.04;++pass){bool improved=false;for(int k=0;k+1<N;++k){
if(!q26(k))continue;I64 dG_m,dE_m;I128 dCost;q24(k,dG_m,dE_m,dCost);if(q02+dCost>B)continue;
DB new_pts=q00(q03+dG_m,q04+dE_m,q02+dCost);DB old_pts=q00(q03,q04,q02);
if(new_pts>old_pts+1e-13){q25(k,dG_m,dE_m,dCost);improved=true;}}if(!improved)break;}q06();}void q47(int L,int R_idx){int len=R_idx-L+1;if(len<3)return;
VEC<int>sub(pi.begin()+L,pi.begin()+R_idx+1);VEC<int>indeg(len,0);for(int a=0;a<len;++a){for(int b=0;b<len;++b){if(a!=b&&q50(sub[a],sub[b]))indeg[b]++;
}}VEC<uint8_t>used(len,0);VEC<int>rebuilt;rebuilt.reserve(len);int prev_u=(L>0)?pi[L-1]:-1;int next_u=(R_idx+1<N)?pi[R_idx+1]:-1;DB wG=(U_val>0.0)?(0.001/max(1e-6,(DB)(Q_sum_m+q03)*0.001)):0.0;
DB wE=0.002*0.001;DB wC=1.0/(DB)(B);I128 ctx=L0+P_O[L];for(int step=0;step<len;++step){int pos_k=L+step;int best_idx=-1;DB best_sc=-1e30;bool urgent=false;
for(int a=0;a<len;++a){if(!used[a]&&indeg[a]==0&&pos_k>=q3c[sub[a]]&&pos_k<=q3d[sub[a]]&&q3d[sub[a]]==pos_k){best_idx=a;urgent=true;break;}}if(!urgent){
for(int a=0;a<len;++a){if(used[a]||indeg[a]>0)continue;int u=sub[a];if(pos_k<q3c[u]||pos_k>q3d[u])continue;DB sc=0.0;if(prev_u>=0)sc+=wG*q08(prev_u,u)-wE*q09(prev_u,u);
if(step==len-1&&next_u>=0)sc+=wG*q08(u,next_u)-wE*q09(u,next_u);I128 c=(I128)(pin[u])*ctx+(I128)(pout[u])*O[u];sc-=wC*(DB)(c);sc+=0.0002*rng.q4a();if(sc>best_sc){
best_sc=sc;best_idx=a;}}}if(best_idx==-1)return;int chosen=sub[best_idx];used[best_idx]=1;rebuilt.push_back(chosen);prev_u=chosen;ctx+=O[chosen];for(int b=0;b<len;++b){
if(!used[b]&&q50(chosen,sub[b]))indeg[b]--;}}VEC<int>saved=pi;for(int s=0;s<len;++s)pi[L+s]=rebuilt[s];q05();if(q02>B){pi=std::move(saved);
q05();}else{
q06();}}DB q43(DB q52){VEC<DB>deltas;deltas.reserve(160);DB base_obj=q01(q03,q04,q02,q52);for(int t=0;t<160;++t){if(t&1){int k=rng.q4b(0,N-2);if(q26(k)){
I64 dG_m,dE_m;I128 dCost;q24(k,dG_m,dE_m,dCost);DB nobj=q01(q03+dG_m,q04+dE_m,q02+dCost,q52);DB d=abs(nobj-base_obj);if(d>1e-12)deltas.push_back(d);}}
else{int i=rng.q4b(0,N-1);int lo=max(q3c[pi[i]],i-20);int hi=min(q3d[pi[i]],i+20);if(lo<hi){int j=rng.q4b(lo,hi);if(q23(i,j)){I64 dG_m,dE_m;I128 dCost;
q21(i,j,dG_m,dE_m,dCost);DB nobj=q01(q03+dG_m,q04+dE_m,q02+dCost,q52);DB d=abs(nobj-base_obj);if(d>1e-12)deltas.push_back(d);}}}}if(deltas.empty())return 0.005;
nth_element(deltas.begin(),deltas.begin()+deltas.size()/2,deltas.end());DB med=deltas[deltas.size()/2];return clamp(med*2.5,2e-4,0.025);}public:SolverV5Beam():timer(4.05),rng(202612170930ULL){
}void read_input(){N=FastIO::read_int();if(N<=0)return;L0=FastIO::read_ll();B=FastIO::read_ll();Q_m.resize(N);O.resize(N);pin.resize(N);pout.resize(N);
Q_sum_m=0;for(int i=0;i<N;++i){Q_m[i]=FastIO::read_milli();O[i]=FastIO::read_ll();pin[i]=FastIO::read_ll();pout[i]=FastIO::read_ll();Q_sum_m+=Q_m[i];}
U_val=(DB)(Q_sum_m)*0.001+100.0*(N-1);S_m.resize(N*N);R_m.resize(N*N);for(int i=0;i<N*N;++i)S_m[i]=FastIO::read_milli();for(int i=0;i<N*N;++i)R_m[i]=FastIO::read_milli();
M=FastIO::read_int();adj.assign(N,{});q38.assign(N,{});q39.assign(N*N,0);for(int e=0;e<M;++e){int u=FastIO::read_int()-1;int v=FastIO::read_int()-1;adj[u].push_back(v);
q38[v].push_back(u);q39[u*N+v]=1;}q3a.resize(N);
q3b.resize(N);for(int i=0;i<N;++i){q3a[i]=FastIO::read_int()-1;q3b[i]=FastIO::read_int()-1;}pi.resize(N);
pos.resize(N);q2b.resize(N);q2c.resize(N);P_O.assign(N+1,0);P_pin.assign(N+1,0);pen.assign(N*N,0);}void solve(){read_input();if(N<=0)return;if(N==1){cout<<"1\n";
return;}q19();DB alpha0=(U_val>0.0)?(1.0/max(1.0,(DB)(Q_sum_m)*0.001+20.0*(N-1))):0.0;q17(alpha0);struct Config{DB wspt,col,risk,edf,noise;};Config cfgs[]={
{10.0,0.0,0.0,1.0,0.0},{1.0,1.0,0.2,2.0,0.0},{0.0,2.0,1.0,1.5,0.0},{0.0,0.0,0.0,10.0,0.01},{5.0,1.5,0.5,1.5,0.5},{2.0,2.5,1.5,1.0,1.0},};VEC<int>cand;
for(int s=0;s<6&&timer.q4e()<0.05;++s){const auto&cfg=cfgs[s];if(q41(cfg.wspt,cfg.col,cfg.risk,cfg.edf,cfg.noise,cand)){pi=std::move(cand);q05();if(q02>B)q42(0.03);
if(q02<=B)q45(2);}}VEC<int>q5c=q32;bool q61=q2e;DB q62=q2f;q16(0.35);bool q5d=q2e&&(!q61||q2f>q62+1e-12);if(!q2e){for(int s=0;s<12&&!q2e;++s){const auto&cfg=cfgs[s%6];
if(q41(cfg.wspt,cfg.col,cfg.risk,cfg.edf,cfg.noise+1.5,cand)){pi=std::move(cand);q05();if(q02>B)q42(0.05);if(q02<=B)q45(2);}}}if(!q2e){pi=q2d;q05();q42(0.4);
q06();if(!q2e){q32=pi;q31=q03;q30=q02;q2e=true;}}if(timer.q4d()>0.25){DB alpha_d=(U_val>0.0)?(1.0/max(1.0,(DB)(Q_sum_m+q31)*0.001)):0.0;q17(alpha_d);}
pi=q32;q05();if(N<=18){q40(1.0);q40(1.0);}auto q5b=[&](DB seg_end,DB T_hi,DB T_lo,bool allow_lns,uint64_t&total_iter){DB seg_start=timer.q4e();if(seg_start>=seg_end)return;
DB q52=10.0;DB T=T_hi;DB cur_obj=q01(q03,q04,q02,q52);uint64_t iter=0,last_lns=0;int span_shift=max(45,N/2);while(true){if((iter&511ULL)==0){DB el=timer.q4e();

if(el>=seg_end)break;DB progress=min(1.0,max(0.0,(el-seg_start)/max(0.05,seg_end-seg_start)));T=T_hi*pow(T_lo/T_hi,progress);DB rho_max=(q2e&&(DB)(q30)>0.96*(DB)(B))?190.0:990.0;
q52=10.0+rho_max*progress*progress;cur_obj=q01(q03,q04,q02,q52);}iter++;total_iter++;DB mv=rng.q4a();if(mv<0.24){int k=rng.q4b(0,N-2);if(q26(k)){I64 dG_m,dE_m;
I128 dCost;q24(k,dG_m,dE_m,dCost);DB new_obj=q01(q03+dG_m,q04+dE_m,q02+dCost,q52);DB delta=new_obj-cur_obj;if(delta>=0.0||(delta>-14.0*T&&rng.q4a()<exp(delta/T))){
q25(k,dG_m,dE_m,dCost);cur_obj=new_obj;q06();}}}else if(mv<0.44){int i=rng.q4b(0,N-1);int u=pi[i];bool use_succ=(rng.q4a()<0.5);const auto&plist=use_succ?q36[u]:q37[u];
if(!plist.empty()){int v=plist[rng.q4b(0,(int)(plist.size())-1)];int pv=pos[v];int j=use_succ?(pv>i?pv-1:pv):(pv<i?pv+1:pv);if(j>=0&&j<N&&q23(i,j)){I64 dG_m,dE_m;
I128 dCost;q21(i,j,dG_m,dE_m,dCost);DB new_obj=q01(q03+dG_m,q04+dE_m,q02+dCost,q52);DB delta=new_obj-cur_obj;if(delta>=0.0||(delta>-14.0*T&&rng.q4a()<exp(delta/T))){
q22(i,j,dG_m,dE_m,dCost);cur_obj=new_obj;q06();}}}}else if(mv<0.64){int i=rng.q4b(0,N-1);int lo=max(q3c[pi[i]],i-span_shift);int hi=min(q3d[pi[i]],i+span_shift);
if(lo<hi){int j=rng.q4b(lo,hi);if(q23(i,j)){I64 dG_m,dE_m;I128 dCost;q21(i,j,dG_m,dE_m,dCost);DB new_obj=q01(q03+dG_m,q04+dE_m,q02+dCost,q52);DB delta=new_obj-cur_obj;
if(delta>=0.0||(delta>-14.0*T&&rng.q4a()<exp(delta/T))){q22(i,j,dG_m,dE_m,dCost);cur_obj=new_obj;q06();}}}}else if(mv<0.84){int i=rng.q4b(0,N-2);int j=rng.q4b(i+1,N-1);
if(q29(i,j)){I64 dG_m,dE_m;
I128 dCost;q27(i,j,dG_m,dE_m,dCost);DB new_obj=q01(q03+dG_m,q04+dE_m,q02+dCost,q52);DB delta=new_obj-cur_obj;if(delta>=0.0||(delta>-14.0*T&&rng.q4a()<exp(delta/T))){
q28(i,j,dG_m,dE_m,dCost);cur_obj=new_obj;q06();}}}else if(mv<0.94){DB rp=rng.q4a();int L=(rp<0.55)?2:((rp<0.85)?3:4);if(N>L){int i=rng.q4b(0,N-L);int lo=max(0,i-40),hi=min(N-L,i+40);
if(lo<hi){int j=rng.q4b(lo,hi);if(q0e(i,L,j)){I64 dG_m,dE_m;I128 dCost;q0c(i,L,j,dG_m,dE_m,dCost);DB new_obj=q01(q03+dG_m,q04+dE_m,q02+dCost,q52);DB delta=new_obj-cur_obj;
if(delta>=0.0||(delta>-14.0*T&&rng.q4a()<exp(delta/T))){q0d(i,L,j,dG_m,dE_m,dCost);cur_obj=new_obj;q06();}}}}}else{if(N>=4){int i=rng.q4b(0,N-3);int j=rng.q4b(i+2,min(N-1,i+14));
q51(i,j,T,q52,cur_obj);}}if(allow_lns&&iter-last_lns>=4096ULL){last_lns=iter;if(timer.q4e()>=seg_end)break;if(q02>B||rng.q4a()<0.28){pi=q32;q05();cur_obj=q01(q03,q04,q02,q52);
}else{DB kick_r=rng.q4a();if(N>=10&&kick_r<0.50){int k_lo=min(6,N/3),k_hi=min(12,N/3);q11(rng.q4b(k_lo,k_hi));}else if(N>=8&&kick_r<0.65){q44();}else if(N>=6){
int wlen=rng.q4b(4,min(N,18));int L=rng.q4b(0,N-wlen);q47(L,L+wlen-1);}cur_obj=q01(q03,q04,q02,q52);}}}};DB sa_start=timer.q4e();DB sa_end=(N<=18)?min(0.55,sa_start+0.15):3.16;
DB T_start=q43(10.0);DB q53=clamp(T_start*0.25,1e-4,2e-3);uint64_t iter=0;if(N>100&&q5d&&q61&&sa_end-sa_start>1.2){VEC<int>beam_pi=q32;DB t_mid=timer.q4e()+0.40;
pi=q5c;q05();DB T_init=q43(10.0);q5b(t_mid,T_init,max(1e-4,T_init*0.05),false,iter);VEC<int>q5e=pi;DB q5f=q00(q03,q04,q02);pi=beam_pi;
q05();DB t_mid2=timer.q4e()+0.40;
q5b(t_mid2,T_start,max(1e-4,T_start*0.05),false,iter);DB q60=q00(q03,q04,q02);if(q5f>q60&&q2f<=q5f+1e-12){pi=q5e;q05();q06();}else{pi=q32;q05();}DB T_cont=max(1e-4,max(T_start,T_init)*0.15);
q5b(sa_end,T_cont,1e-6,true,iter);}else{q5b(sa_end,T_start,1e-6,true,iter);}(void)iter;pi=q32;q05();q1e(1);q0a(20,2);q1d(1);if(N>18){for(int r=0;r<24&&N>=12&&timer.q4e()<3.48;++r){
int k_lo=min(18,max(4,N/4)),k_hi=min(26,max(k_lo,N/3));if(q10(rng.q4b(k_lo,k_hi),r&1)){q1e(1);}}pi=q32;q05();q1b(3.68,q53);pi=q32;q05();q1a(3.78);q13(3.89);
int KB=min(N,18);if(KB>=13&&timer.q4e()<3.96){int stepB=(N>180)?6:3;for(int L=0;L+KB<=N&&timer.q4e()<3.96;L+=stepB){q15(L,KB,48);}if(N>KB&&timer.q4e()<3.96){
q15(N-KB,KB,48);}}int K12=min(N,12);if(K12>=2&&timer.q4e()<4.01){int step=(N>180)?4:2;for(int pass=0;pass<2&&timer.q4e()<4.01;++pass){bool any_imp=false;
for(int L=(pass%step);L+K12<=N&&timer.q4e()<4.01;L+=step){if(q14(L,K12))any_imp=true;}if(N>K12&&timer.q4e()<4.01){if(q14(N-K12,K12))any_imp=true;}if(!any_imp)break;
}}}q1e(1);q0a(20,1);q45(4);for(int k=0;k<N;++k){if(k>0)cout<<' ';cout<<(q32[k]+1);}cout<<'\n';}};int main(){ios_base::sync_with_stdio(false);cin.tie(nullptr);
SolverV5Beam solver;solver.solve();return 0;}
