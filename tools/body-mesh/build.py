"""
Lower body (a little above the hips down) for the 3D replay, from MakeHuman's base mesh
(released CC0 in 2020 by Data Collection AB). Writes public/body/lowerbody.json:
  mid:  full-resolution quads (laser grid look) + triangles
  low:  decimated triangles (low-poly look)
  joints: rest positions of hips, knees, ankles, heels, toes, mid-shoulders
All in metres, y up, +x = the body's left, +z forward, origin between the hip joints.

  pip install numpy fast-simplification
  python tools/body-mesh/build.py
"""
import collections, json, os, urllib.request
from pathlib import Path
import numpy as np
import fast_simplification as fs

URL = 'https://raw.githubusercontent.com/makehumancommunity/makehuman/master/makehuman/data/3dobjs/base.obj'
CACHE = Path.home() / '.cache' / 'locstep-body' / 'base.obj'
OUT = Path(__file__).resolve().parents[2] / 'public' / 'body' / 'lowerbody.json'
if not CACHE.exists():
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    urllib.request.urlretrieve(URL, CACHE)
V=[]; groups=collections.defaultdict(list); g=None
for line in open(CACHE):
    if line.startswith('v '): V.append([float(x) for x in line.split()[1:4]])
    elif line.startswith('g '): g=line.split()[1]
    elif line.startswith('f '): groups[g].append([int(t.split('/')[0])-1 for t in line.split()[1:]])
V=np.array(V)/10.0  # dm -> m
def center(name):
    idx=np.unique(np.concatenate([np.array(f) for f in groups[name]])); return V[idx].mean(0)
hipL=center('joint-l-upper-leg'); hipR=center('joint-r-upper-leg')
origin=(hipL+hipR)/2
V=V-origin
J={k:center(n) for k,n in [('hipL','joint-l-upper-leg'),('hipR','joint-r-upper-leg'),('kneeL','joint-l-knee'),('kneeR','joint-r-knee'),('ankleL','joint-l-ankle'),('ankleR','joint-r-ankle'),('shoulderMid','joint-spine-1')]}
CUT=0.17  # m above the hip joints
Q=np.array(groups['body'])
keep=Q[(V[Q][:,:,1]<CUT).all(1)]
# connected component containing the pelvis
adj=collections.defaultdict(set)
for f in keep:
    for a in f:
        adj[a].update(f)
start=keep[np.argmin(np.abs(V[keep].mean(1)).sum(1))][0]
seen={start}; st=[start]
while st:
    a=st.pop()
    for b in adj[a]:
        if b not in seen: seen.add(b); st.append(b)
keep=np.array([f for f in keep if f[0] in seen])
used=np.unique(keep); remap=-np.ones(len(V),int); remap[used]=np.arange(len(used))
P=V[used]; Q=remap[keep]
print('lower body verts',len(P),'quads',len(Q))
floor=P[:,1].min()

# Round the toes off: cut each foot just behind the toes and replace them with a smooth toe
# box (rings that shrink to a rounded tip, sole kept flat, big-toe side a little longer), so
# the feet read as a simple shoe-like shape instead of bare toes.
TOE_LEN=0.07     # m of the front of the foot replaced
TOE_RINGS=10
TOE_TOP=0.55     # toe box height at the tip, as a share of the cut's height
def round_toes(P,Q,sx):
    side=np.sign(P[:,0])==sx
    low=P[:,1]<floor+0.12
    tip=P[side&low][:,2].max()
    z0=tip-TOE_LEN
    front=side&low&(P[:,2]>z0)
    drop=front[Q].any(1)
    Qk=Q[~drop]
    # the cut: edges of the kept faces used once, among vertices near the cut
    cnt=collections.Counter()
    for f in Qk:
        for e in range(4):
            a,b=f[e],f[(e+1)%4]; cnt[(min(a,b),max(a,b))]+=1
    near=side&low&(P[:,2]>z0-0.03)
    nb=collections.defaultdict(list)
    for (a,b),c in cnt.items():
        if c==1 and near[a] and near[b]: nb[a].append(b); nb[b].append(a)
    # walk the largest loop
    best=[]; seen=set()
    for s0 in nb:
        if s0 in seen: continue
        loop=[s0]; seen.add(s0); prev=None; cur=s0
        while True:
            nxt=[v for v in nb[cur] if v!=prev and (v not in seen or (v==s0 and len(loop)>2))]
            if not nxt or nxt[0]==s0: break
            prev,cur=cur,nxt[0]; loop.append(cur); seen.add(cur)
        if len(loop)>len(best): best=loop
    loop=np.array(best)
    L=P[loop]; c=L.mean(0)
    # orient the loop consistently (counter-clockwise seen from the front)
    ang=np.arctan2(L[:,1]-c[1],L[:,0]-c[0])
    if np.sum(np.diff(np.unwrap(ang)))<0: loop=loop[::-1]; L=P[loop]
    length=tip-L[:,2].mean()
    medial=np.clip((sx*c[0]-sx*L[:,0])/max(1e-3,np.ptp(L[:,0])/2),-1,1)  # +1 toward the body's midline
    hfrac=np.clip((L[:,1]-floor)/max(1e-3,L[:,1].max()-floor),0,1)  # 0 at the sole, 1 on top
    newP=[]; rings=[loop]
    n0=len(P)
    for k in range(1,TOE_RINGS+1):
        u=k/TOE_RINGS
        sw=np.cos(u*np.pi/2)**0.45           # plan view: rounded
        sh=1-(1-TOE_TOP)*np.sin(u*np.pi/2)   # height: lowers toward the tip
        idx=[]
        for i,v in enumerate(L):
            q=v.copy()
            q[0]=c[0]+(v[0]-c[0])*sw
            q[1]=floor+(v[1]-floor)*sh
            # big toe side reaches further; the top curves down and back to the tip
            reach=length*(1+0.12*medial[i])*(0.7+0.3*np.sqrt(max(0.0,1-hfrac[i]**2)))
            q[2]=v[2]+(c[2]+reach-v[2])*np.sin(u*np.pi/2)
            idx.append(n0+len(newP)); newP.append(q)
        rings.append(np.array(idx))
    P2=np.vstack([P,np.array(newP)])
    add=[]
    m=len(loop)
    for r in range(TOE_RINGS):
        A,B=rings[r],rings[r+1]
        for i in range(m):
            j=(i+1)%m
            add.append([A[i],B[i],B[j],A[j]])
    Q2=np.vstack([Qk,np.array(add)])
    print('toes',('L' if sx>0 else 'R'),'cut loop',m,'verts, dropped',int(drop.sum()),'faces')
    return P2,Q2
for sx in (1,-1): P,Q=round_toes(P,Q,sx)
# drop vertices no face uses any more
used=np.unique(Q); remap=-np.ones(len(P),int); remap[used]=np.arange(len(used))
P=P[used]; Q=remap[Q]

for s,sx in [('L',1),('R',-1)]:
    foot=P[(np.sign(P[:,0])==sx)&(P[:,1]<floor+0.03)]
    J['heel'+s]=foot[np.argmin(foot[:,2])].copy()
    J['toe'+s]=foot[np.argmax(foot[:,2])].copy()
    J['heel'+s][1]=floor; J['toe'+s][1]=floor
print({k:np.round(v,3).tolist() for k,v in J.items()})
# triangles for the solid style, decimated to mid/low poly
T=np.concatenate([Q[:,[0,1,2]],Q[:,[0,2,3]]])
out={}
for name,target in [('mid',0.0),('low',0.80)]:
    if target:
        p2,t2=fs.simplify(P.astype(np.float32),T.astype(np.int32),target_reduction=target)
    else:
        p2,t2=P,T
    print(name,len(p2),'verts',len(t2),'tris')
    out[name]={'p':np.round(np.asarray(p2),4).ravel().tolist(),'t':np.asarray(t2).ravel().tolist()}
# quads (for the laser grid lines) on the full mesh
out['mid']['q']=Q.ravel().tolist()
out['joints']={k:np.round(v,4).tolist() for k,v in J.items()}
out['license']='MakeHuman base mesh, CC0 (released by Data Collection AB, 2020). Cut to the lower body.'
json.dump(out,open(OUT,'w'),separators=(',',':'))
print(OUT, os.path.getsize(OUT), 'bytes')
