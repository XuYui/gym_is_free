"""用 manifest.json 里的真实样本评估求解器：识别是否成功、点击点是否落在正确字形上。"""
import json
import os
import sys

import numpy as np
import cv2

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, 'vendor'))

from solve_server import Solver  # noqa: E402

SAMPLES = os.path.join(HERE, 'samples')
TOL = 14


def in_box(px, py, box):
    return (box[0] - TOL) <= px <= (box[2] + TOL) and (box[1] - TOL) <= py <= (box[3] + TOL)


def main():
    with open(os.path.join(SAMPLES, 'manifest.json'), encoding='utf-8') as f:
        manifest = json.load(f)
    solver = Solver()
    ok_count = 0
    for name, meta in manifest.items():
        img = cv2.imdecode(np.fromfile(os.path.join(SAMPLES, name), dtype=np.uint8), cv2.IMREAD_COLOR)
        words = list(meta['prompt'])
        res = solver.solve(img, words)
        verdict = 'FAIL'
        detail = res.get('reason', '')
        if res.get('ok'):
            wrong = []
            for w, p in zip(words, res['points']):
                box = meta['glyphs'].get(w)
                if not box or not in_box(p['x_rel'], p['y_rel'], box):
                    wrong.append(w)
            if wrong:
                verdict = 'WRONG'
                detail = f'落在错误位置：{wrong}'
            else:
                verdict = 'PASS'
                ok_count += 1
                detail = ' '.join(f"{p['word']}{p['votes']}" for p in res['points'])
        print(f'{verdict} {name} 提示={meta["prompt"]} -> {detail}')
        if res.get('candidates'):
            print('      候选：' + ' '.join(f"{c['text'] or '?'}{c['votes']}/{c['total']}{c['src'][0]}" for c in res['candidates']))
    print(f'--- {ok_count}/{len(manifest)} 全对')


if __name__ == '__main__':
    main()
