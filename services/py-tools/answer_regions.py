"""Merge answer panels while tracking the source region indices."""

from __future__ import annotations

from typing import TYPE_CHECKING, Literal

if TYPE_CHECKING:
    from compute_fs import AnswerSliceRegion

Panel = tuple[Literal['data', 'work'], str, tuple[float, float, float, float], str]


def _bbox_overlap(
    a: tuple[float, float, float, float],
    b: tuple[float, float, float, float],
) -> tuple[float, float]:
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    iw, ih = max(0.0, ix2 - ix1), max(0.0, iy2 - iy1)
    inter = iw * ih
    if inter <= 0.0:
        return 0.0, 0.0
    area_a = max(1.0, (a[2] - a[0]) * (a[3] - a[1]))
    area_b = max(1.0, (b[2] - b[0]) * (b[3] - b[1]))
    union = area_a + area_b - inter
    return (inter / union if union > 0.0 else 0.0), (inter / min(area_a, area_b))


def select_answer_regions(
    regions: list[AnswerSliceRegion], source_root: Literal['data', 'work'], max_regions: int,
) -> tuple[list[Panel], list[list[int]], list[int]]:
    # Merge high-overlap regions on the same source image
    merged: list[Panel] = []
    coverage: list[list[int]] = []
    for index, reg in enumerate(regions):
        covered = [index]
        r_root: Literal['data', 'work'] = reg.source_root or source_root
        cur_box = reg.bbox
        cur_kind = reg.kind
        changed = True
        while changed:
            changed = False
            for i, (m_root, m_key, m_box, m_kind) in enumerate(merged):
                if m_root == r_root and m_key == reg.source_key:
                    iou, min_ov = _bbox_overlap(m_box, cur_box)
                    if iou >= 0.35 or min_ov >= 0.55:
                        cur_box = (
                            min(m_box[0], cur_box[0]),
                            min(m_box[1], cur_box[1]),
                            max(m_box[2], cur_box[2]),
                            max(m_box[3], cur_box[3]),
                        )
                        cur_kind = 'annotated_figure' if 'annotated_figure' in (m_kind, cur_kind) else 'work'
                        covered.extend(coverage.pop(i))
                        merged.pop(i)
                        changed = True
                        break
        merged.append((r_root, reg.source_key, cur_box, cur_kind))
        coverage.append(sorted(covered))

    # Reserve every annotated panel, even when that exceeds a display limit.
    # Keep source order among retained panels and report every input index.
    priority = [i for i, item in enumerate(merged) if item[3] == 'annotated_figure']
    work = [i for i, item in enumerate(merged) if item[3] == 'work']
    selected = sorted(priority + work[:max(0, max_regions - len(priority))],
                      key=lambda i: coverage[i][0])
    effective = [merged[i] for i in selected]
    omitted = sorted(index for i in set(range(len(merged))) - set(selected) for index in coverage[i])
    return effective, [coverage[i] for i in selected], omitted
