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


def test_shadow_clean_preserves_gray_geometry_shade_light_blue_bar_and_red_stamp():
    """带阴影拍照卷中包含 200×200 灰色几何阴影区（BGR=(155,155,155)）、浅蓝统计柱（BGR=(235,210,190)）
    与红色印章块（BGR=(40,40,210)）经 shadow_clean 后：纸底提亮至 > 242，而灰阴影、浅蓝柱与红印章
    内部绝不被抹成纯白 [255,255,255]。"""
    h, w = 800, 960
    gx = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
    gy = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]
    shade = 0.5 * gx + 0.5 * gy
    # 渐暗发黄拍照纸底（RGB 顺序）：左上 (232,224,200) -> 右下 (172,164,142)
    r = np.clip(232.0 - 60.0 * shade, 0, 255)
    g = np.clip(224.0 - 60.0 * shade, 0, 255)
    b = np.clip(200.0 - 58.0 * shade, 0, 255)
    canvas = np.stack([r, g, b], axis=2).astype(np.uint8)

    # 1) 200×200 灰色几何阴影区（BGR=(155,155,155) => RGB=(155,155,155)）
    canvas[180:380, 100:300] = (155, 155, 155)
    # 2) 140×200 浅蓝统计柱（BGR=(235,210,190) => RGB=(190,210,235)）
    canvas[180:380, 410:550] = (190, 210, 235)
    # 3) 140×140 红色印章块（BGR=(40,40,210) => RGB=(210,40,40)）
    canvas[470:610, 620:760] = (210, 40, 40)

    payload = _encode_pil(Image.fromarray(canvas, mode='RGB'), fmt='PNG')
    res = client.post('/image/scan', json={'data': payload, 'mode': 'shadow_clean', 'deskew': False})
    assert res.status_code == 200, res.text
    out = _decode_rgb(res.json()['data'])

    # 纸底左上与右下空白处均提亮至 > 242
    tl_paper = out[30:90, 30:90].mean(axis=(0, 1))
    br_paper = out[700:760, 840:920].mean(axis=(0, 1))
    assert float(tl_paper.min()) > 242.0, f'top-left paper not white: {tl_paper}'
    assert float(br_paper.min()) > 242.0, f'bottom-right paper not white: {br_paper}'

    # 灰色几何阴影区中心绝不漂白成 [255,255,255]
    gray_center = out[240:320, 160:240].mean(axis=(0, 1))
    gray_luma = float(0.299 * gray_center[0] + 0.587 * gray_center[1] + 0.114 * gray_center[2])
    assert gray_luma < 230.0, f'gray geometry shade washed out: {gray_center} (luma={gray_luma})'

    # 浅蓝统计柱中心保留明显蓝色通道优势，绝不漂白成纯白
    blue_center = out[240:320, 450:510].mean(axis=(0, 1))
    assert float(blue_center[2] - blue_center[0]) > 20.0, f'light-blue bar washed out: {blue_center}'
    assert float(blue_center.min()) < 235.0, f'light-blue bar clipped to white: {blue_center}'

    # 红色印章块中心保留鲜明红色，绝不被 ink_mask 除爆成纯白
    red_center = out[510:570, 660:720].mean(axis=(0, 1))
    assert float(red_center[0]) > 190.0, f'red stamp channel weak: {red_center}'
    assert float(red_center[0] - red_center[1]) > 110.0, f'red stamp washed out: {red_center}'
    assert float(red_center[0] - red_center[2]) > 100.0, f'red stamp blue contrast lost: {red_center}'


def test_shadow_clean_protects_dark_screenshot_from_bleaching():
    """深色模式截图（背景 BGR=(30,32,36)）调用 shadow_clean 触发非纸面保护，绝不反相炸白。"""
    h, w = 480, 640
    # BGR=(30,32,36) => RGB=(36,32,30)
    dark = np.full((h, w, 3), (36, 32, 30), dtype=np.uint8)
    # 模拟少量浅色文字行
    for y in range(80, 400, 60):
        dark[y : y + 4, 80:460] = (225, 228, 232)

    payload = _encode_pil(Image.fromarray(dark, mode='RGB'), fmt='PNG')
    res = client.post('/image/scan', json={'data': payload, 'mode': 'shadow_clean', 'deskew': False})
    assert res.status_code == 200, res.text
    out = _decode_rgb(res.json()['data'])
    bg_mean = float(out[20:60, 20:200].mean())
    assert bg_mean < 55.0, f'dark screenshot background was bleached/inverted: mean={bg_mean}'


def test_perspective_scan_preserves_explicit_tilted_42deg_quad_and_rejects_bowtie():
    """倾斜 42° 的纸面显式传入 [tl, tr, br, bl]（即使 tr.x + tr.y < tl.x + tl.y）时，
    严禁 argmin(x+y) 重排成横躺 90°；同时拒绝自交蝴蝶结四边形返回 422。"""
    h, w = 900, 900
    scene = np.full((h, w, 3), (45, 45, 50), dtype=np.uint8)
    # 逆时针倾斜约 42° 的纸张四角（像素坐标）：
    # tl=(160, 390) -> x+y=550; tr=(430, 120) -> x+y=550? 令 tr=(410, 100) -> x+y=510 < tl(550)!
    tl = np.array([160.0, 390.0], dtype=np.float32)
    tr = np.array([410.0, 100.0], dtype=np.float32)
    br = np.array([760.0, 410.0], dtype=np.float32)
    bl = np.array([510.0, 700.0], dtype=np.float32)
    assert (tr[0] + tr[1]) < (tl[0] + tl[1])

    quad_px = np.array([tl, tr, br, bl], dtype=np.int32)
    cv2.fillConvexPoly(scene, quad_px, (238, 236, 230))
    # 在纸张顶部边（靠近 tl-tr）画鲜红标记块，在底部边（靠近 bl-br）画鲜蓝标记块
    top_mark = (0.42 * tl + 0.42 * tr + 0.08 * br + 0.08 * bl).astype(np.int32)
    bot_mark = (0.08 * tl + 0.08 * tr + 0.42 * br + 0.42 * bl).astype(np.int32)
    cv2.circle(scene, tuple(top_mark), 34, (220, 30, 30), -1)
    cv2.circle(scene, tuple(bot_mark), 34, (30, 40, 220), -1)

    norm_corners = [[float(pt[0]) / w * 1000.0, float(pt[1]) / h * 1000.0] for pt in (tl, tr, br, bl)]
    payload = _encode_pil(Image.fromarray(scene, mode='RGB'), fmt='PNG')
    res = client.post(
        '/image/scan',
        json={'data': payload, 'mode': 'perspective_scan', 'corners': norm_corners, 'deskew': False},
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body['applied_warp'] is True
    # 返回的 corners[0] 仍保持用户指定的 tl，未被 argmin(x+y) 抢换为 tr
    assert abs(body['corners'][0][0] - norm_corners[0][0]) < 1.0
    assert abs(body['corners'][0][1] - norm_corners[0][1]) < 1.0

    out = _decode_rgb(body['data'])
    oh, ow = out.shape[:2]
    # 红标记应保持在拉正后图片的上部居中区域，蓝标记应保持在下部居中区域（证明未旋转 90°）
    top_region = out[int(oh * 0.08) : int(oh * 0.24), int(ow * 0.42) : int(ow * 0.58)]
    bot_region = out[int(oh * 0.76) : int(oh * 0.92), int(ow * 0.42) : int(ow * 0.58)]
    # 取最饱和像素（红 / 蓝）校验方向
    top_redness = (top_region[:, :, 0].astype(np.int16) - top_region[:, :, 2].astype(np.int16)).max()
    bot_blueness = (bot_region[:, :, 2].astype(np.int16) - bot_region[:, :, 0].astype(np.int16)).max()
    assert int(top_redness) > 100, f'top red marker rotated out of top edge: max_redness={top_redness}'
    assert int(bot_blueness) > 100, f'bottom blue marker rotated out of bottom edge: max_blueness={bot_blueness}'

    # 自交蝴蝶结四边形必须被拒绝返回 422
    bowtie_res = client.post(
        '/image/scan',
        json={
            'data': payload,
            'mode': 'perspective_scan',
            'corners': [[100.0, 100.0], [900.0, 900.0], [900.0, 100.0], [100.0, 900.0]],
        },
    )
    assert bowtie_res.status_code == 422
