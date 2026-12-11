import base64
from io import BytesIO

import cv2
from fastapi.testclient import TestClient
import numpy as np
from PIL import Image

from app import app

client = TestClient(app)


def _encode_pil(img: Image.Image, fmt: str = 'PNG') -> str:
    buf = BytesIO()
    if fmt.upper() == 'JPEG':
        img.save(buf, format='JPEG', quality=95)
    else:
        img.save(buf, format=fmt)
    return base64.b64encode(buf.getvalue()).decode('ascii')


def _decode_rgb(data_b64: str) -> np.ndarray:
    raw = base64.b64decode(data_b64)
    with Image.open(BytesIO(raw)) as img:
        return np.asarray(img.convert('RGB'), dtype=np.uint8)


def test_shadow_clean_lifts_yellow_shadow_while_preserving_pencil_and_red_ink():
    """带渐暗黄灰阴影 + 浅灰铅笔线 RGB(165,165,165) + 红笔批注 RGB(210,40,40) 经 shadow_clean 后：
    阴影纸底提亮至 > 245 纯白，同时浅灰铅笔线与红笔色彩清晰保留未被抹白。"""
    h, w = 480, 640
    # 构造平滑渐暗的黄灰阴影纸面：左上 (232, 224, 200) -> 右下 (155, 146, 120)
    gx = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
    gy = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]
    shade = 0.5 * gx + 0.5 * gy
    r = np.clip(232.0 - 77.0 * shade, 0, 255)
    g = np.clip(224.0 - 78.0 * shade, 0, 255)
    b = np.clip(200.0 - 80.0 * shade, 0, 255)
    canvas = np.stack([r, g, b], axis=2).astype(np.uint8)

    # 在上半区绘制清晰的浅灰铅笔辅助线 RGB(165, 165, 165)（线宽 6px 避免 JPEG 块模糊）
    pencil_y = 140
    canvas[pencil_y - 3 : pencil_y + 3, 120:420] = (165, 165, 165)

    # 在阴影较重区域绘制红笔批注 RGB(210, 40, 40)
    red_y = 320
    canvas[red_y - 4 : red_y + 4, 200:480] = (210, 40, 40)

    # 绘制一条深墨黑字迹作基准对照
    canvas[220:226, 140:440] = (30, 32, 38)

    payload = _encode_pil(Image.fromarray(canvas, mode='RGB'), fmt='PNG')
    res = client.post(
        '/image/scan',
        json={'data': payload, 'mode': 'shadow_clean', 'deskew': False},
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body['applied_warp'] is False
    assert body['width'] == w
    assert body['height'] == h

    out = _decode_rgb(body['data'])

    # 1) 原先暗黄阴影纸底（左上、中心空白、右下最暗角）均提亮至 > 245 纯白
    top_left_bg = out[30:70, 30:70].mean(axis=(0, 1))
    bottom_right_bg = out[400:450, 520:600].mean(axis=(0, 1))
    assert float(top_left_bg.min()) > 245.0, f'top-left paper not white enough: {top_left_bg}'
    assert float(bottom_right_bg.min()) > 245.0, f'bottom-right shadowed paper not white enough: {bottom_right_bg}'

    # 2) 浅灰铅笔线 RGB(165,165,165) 完整保留灰阶层次，未被抹白
    pencil_patch = out[pencil_y - 1 : pencil_y + 2, 160:380]
    pencil_luma = float(pencil_patch.mean())
    assert pencil_luma < 225.0, f'light gray pencil line was washed out: luma={pencil_luma}'

    # 3) 红笔批注 RGB(210,40,40) 保持鲜明红色色相
    red_patch = out[red_y - 1 : red_y + 2, 240:440].mean(axis=(0, 1))
    assert float(red_patch[0]) > 190.0, f'red channel too weak: {red_patch}'
    assert float(red_patch[0] - red_patch[1]) > 110.0, f'red-green contrast lost: {red_patch}'
    assert float(red_patch[0] - red_patch[2]) > 100.0, f'red-blue contrast lost: {red_patch}'


def test_detect_corners_and_perspective_scan_on_tilted_paper_over_dark_desk():
    """深色桌面上的倾斜白纸可高置信检出四角，并经 perspective_scan / auto 透视拉正去除桌面杂边。"""
    h, w = 800, 640
    # 深色木质桌面背景
    scene = np.full((h, w, 3), (48, 42, 36), dtype=np.uint8)

    # 略微倾斜的试卷凸四边形（面积占比约 56%）
    src_quad = np.array(
        [
            [110, 95],   # tl
            [545, 130],  # tr
            [510, 710],  # br
            [75, 675],   # bl
        ],
        dtype=np.int32,
    )
    cv2.fillConvexPoly(scene, src_quad, (228, 222, 206))
    # 在纸内画几行模拟题干文字与红笔批注，确认形态学闭运算不会被页内字迹干扰
    for line_y in range(210, 620, 48):
        cv2.line(scene, (150, line_y), (460, line_y + 12), (45, 45, 50), 3)
    cv2.line(scene, (180, 350), (410, 360), (205, 45, 45), 4)

    payload = _encode_pil(Image.fromarray(scene, mode='RGB'), fmt='JPEG')

    detect_res = client.post('/image/detect-corners', json={'data': payload})
    assert detect_res.status_code == 200, detect_res.text
    det = detect_res.json()
    assert det['confident'] is True
    assert det['width'] == w
    assert det['height'] == h
    corners = det['corners']
    assert len(corners) == 4

    # 验证输出四角按顺时针 [tl, tr, br, bl] 排列且接近真实四角
    expected_norm = [
        [110 / w * 1000, 95 / h * 1000],
        [545 / w * 1000, 130 / h * 1000],
        [510 / w * 1000, 710 / h * 1000],
        [75 / w * 1000, 675 / h * 1000],
    ]
    for got, exp in zip(corners, expected_norm):
        assert abs(got[0] - exp[0]) < 45.0, f'x mismatch: got={got}, exp={exp}'
        assert abs(got[1] - exp[1]) < 45.0, f'y mismatch: got={got}, exp={exp}'

    # 使用检测到的四角执行 perspective_scan，结果四角应已去除深色桌面变为亮白纸面
    scan_res = client.post(
        '/image/scan',
        json={'data': payload, 'mode': 'perspective_scan', 'corners': corners},
    )
    assert scan_res.status_code == 200, scan_res.text
    scanned = scan_res.json()
    assert scanned['applied_warp'] is True
    out = _decode_rgb(scanned['data'])
    # 拉正后四角边缘内缩 25px 处均为纯白纸底，而非深色桌面 (48, 42, 36)
    oh, ow = out.shape[:2]
    for cy, cx in ((25, 25), (25, ow - 25), (oh - 25, ow - 25), (oh - 25, 25)):
        px = out[cy - 5 : cy + 5, cx - 5 : cx + 5].mean()
        assert px > 220.0, f'desk edge not removed near ({cx},{cy}): mean={px}'

    # mode='auto' 自动触发透视拉平
    auto_res = client.post('/image/scan', json={'data': payload, 'mode': 'auto'})
    assert auto_res.status_code == 200
    assert auto_res.json()['applied_warp'] is True
    assert auto_res.json()['confident'] is True


def test_pure_white_page_returns_not_confident_and_never_auto_crops():
    """纯白全屏图或无明显桌面边界的近景拍卷返回 confident=False 且 auto 模式绝不乱裁。"""
    h, w = 600, 500
    white_page = np.full((h, w, 3), 252, dtype=np.uint8)
    # 页内有黑色题目文字，但没有桌面边界
    for y in range(60, 540, 45):
        cv2.line(white_page, (40, y), (460, y), (35, 35, 40), 2)

    payload = _encode_pil(Image.fromarray(white_page, mode='RGB'), fmt='PNG')
    detect_res = client.post('/image/detect-corners', json={'data': payload})
    assert detect_res.status_code == 200
    det = detect_res.json()
    assert det['confident'] is False
    assert det['corners'] == [[0.0, 0.0], [1000.0, 0.0], [1000.0, 1000.0], [0.0, 1000.0]]

    auto_res = client.post('/image/scan', json={'data': payload, 'mode': 'auto', 'deskew': False})
    assert auto_res.status_code == 200
    body = auto_res.json()
    assert body['confident'] is False
    assert body['applied_warp'] is False
    assert body['width'] == w
    assert body['height'] == h


def test_scan_rotation_and_invalid_corners_rejected():
    img = Image.new('RGB', (400, 300), (240, 238, 232))
    payload = _encode_pil(img, fmt='JPEG')

    rot_res = client.post(
        '/image/scan',
        json={'data': payload, 'mode': 'shadow_clean', 'rotation_deg': 90, 'deskew': False},
    )
    assert rot_res.status_code == 200
    assert rot_res.json()['width'] == 300
    assert rot_res.json()['height'] == 400

    # 退化过小四角 (< 5% 面积) 应被拒绝返回 422
    bad_small = client.post(
        '/image/scan',
        json={
            'data': payload,
            'mode': 'perspective_scan',
            'corners': [[100, 100], [150, 100], [150, 150], [100, 150]],
        },
    )
    assert bad_small.status_code == 422

    # perspective_scan 缺少 corners 返回 422
    missing = client.post('/image/scan', json={'data': payload, 'mode': 'perspective_scan'})
    assert missing.status_code == 422
