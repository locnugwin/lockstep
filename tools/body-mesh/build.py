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
