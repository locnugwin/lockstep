import sys, json, re, math
import numpy as np
SCALE = 0.0254 / 0.45  # asf length units -> metres

def rot(axis, deg):
    a = math.radians(deg); c, s = math.cos(a), math.sin(a)
    if axis == 'x': return np.array([[1,0,0],[0,c,-s],[0,s,c]])
    if axis == 'y': return np.array([[c,0,s],[0,1,0],[-s,0,c]])
    return np.array([[c,-s,0],[s,c,0],[0,0,1]])

def euler(vals, order):  # AMC/ASF: applied in listed order as static axes -> R = R_last ... R_first
    R = np.eye(3)
    for ax, v in zip(order, vals): R = rot(ax, v) @ R
    return R

def parse_asf(path):
    txt = open(path).read()
    bones = {}
    for blk in re.findall(r'begin(.*?)end', txt.split(':bonedata')[1].split(':hierarchy')[0], re.S):
        d = {}
        for line in blk.strip().splitlines():
            p = line.split()
            if not p: continue
            if p[0] == 'name': d['name'] = p[1]
            elif p[0] == 'direction': d['dir'] = np.array(list(map(float, p[1:4])))
            elif p[0] == 'length': d['len'] = float(p[1]) * SCALE
            elif p[0] == 'axis': d['axis'] = (list(map(float, p[1:4])), p[4].lower())
            elif p[0] == 'dof': d['dof'] = p[1:]
        d.setdefault('dof', [])
        C = euler(d['axis'][0], d['axis'][1]); d['C'] = C; d['Ci'] = C.T
        bones[d['name']] = d
    hier = {}
    h = txt.split(':hierarchy')[1]
    for line in re.search(r'begin(.*?)end', h, re.S).group(1).strip().splitlines():
        p = line.split(); hier[p[0]] = p[1:]
    return bones, hier

def parse_amc(path):
    frames, cur = [], None
    for line in open(path):
        line = line.strip()
        if not line or line[0] in '#:': continue
        if line.isdigit():
            cur = {}; frames.append(cur); continue
        p = line.split(); cur[p[0]] = list(map(float, p[1:]))
    return frames

def fk(bones, hier, fr):
    out = {}
    r = fr['root']
    pos = np.array(r[:3]) * SCALE
    M = euler(r[3:6], 'xyz')
    out['root'] = (pos, M)
    def walk(parent):
        ppos, pM = out[parent]
        for ch in hier.get(parent, []):
            b = bones[ch]
            vals = fr.get(ch, [])
            dv = {'rx':0,'ry':0,'rz':0}
            for k, v in zip(b['dof'], vals): dv[k] = v
            R = euler([dv['rx'], dv['ry'], dv['rz']], 'xyz')
            Mb = pM @ b['C'] @ R @ b['Ci']
            out[ch] = (ppos + b['len'] * (Mb @ b['dir']), Mb)
            walk(ch)
    walk('root')
    return out

if __name__ == '__main__':
    bones, hier = parse_asf(sys.argv[1])
    frames = parse_amc(sys.argv[2])
    names = ['root','lhipjoint','lfemur','ltibia','lfoot','ltoes','rhipjoint','rfemur','rtibia','rfoot','rtoes','thorax']
    data = []
    for fr in frames:
        o = fk(bones, hier, fr)
        data.append({n: [round(float(x), 4) for x in o[n][0]] for n in names})
    json.dump({'fps': 120, 'frames': data}, open(sys.argv[3], 'w'))
    print(len(data), 'frames')
