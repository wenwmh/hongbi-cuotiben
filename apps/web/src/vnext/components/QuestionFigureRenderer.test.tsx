import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { QuestionFigureRenderer } from './QuestionFigureRenderer';
import { studentPanels, type RenderPanel } from './figureSource';
import { parseStudent } from '../api/student';

const svg = '<svg viewBox="0 0 50 50"><path d="M1 1 L25 1 L25 25 Z"/></svg>';
const main: RenderPanel = {
  scope: 'stem', panel_index: 1, panel_label: '图1',
  carrier: 'svg', figure_kind: 'geometry', svg_content: svg,
};
const options = Array.from('ABCD', key => ({ key, text: '选项' + key }));
const independent = options.map(({ key }): RenderPanel => ({
  ...main, scope: 'option', option_key: key, panel_label: '',
}));
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('QuestionFigureRenderer', () => {
  it('纯文字选项', () => {
    render(<QuestionFigureRenderer figures={[]} options={options} />);
    expect(screen.getAllByRole('listitem')).toHaveLength(4);
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('主图与纯文字共存', () => {
    render(<QuestionFigureRenderer figures={[main]} options={options} />);
    expect(screen.getByRole('img')).toHaveAttribute('alt', '图1');
    expect(screen.getByText('选项B')).toBeVisible();
  });

  it('跨页面板按印刷顺序排放，视觉单元只出现一次', () => {
    const third = { ...main, panel_index: 3, panel_label: '备用图', evidence_unit_id: 'shared' };
    render(<QuestionFigureRenderer option_media_mode="per_option_figures" figures={[
      third, { ...main, panel_index: 2, panel_label: '图2' }, main,
      { ...independent[0], evidence_unit_id: 'shared' },
    ]} />);
    expect(screen.getAllByRole('img').map(el => el.getAttribute('alt'))).toEqual(['图1', '图2', '备用图']);
  });

  it('共用图不在每个选项重复', () => {
    render(<QuestionFigureRenderer figures={[main]} options={options} option_media_mode="shared_stem_diagram" />);
    expect(screen.getAllByRole('img')).toHaveLength(1);
    for (const li of screen.getAllByRole('listitem')) expect(li.querySelector('img')).toBeNull();
  });

  it('只有选项图，无选项文字', () => {
    render(<QuestionFigureRenderer figures={independent} option_media_mode="per_option_figures" />);
    expect(screen.getAllByRole('img')).toHaveLength(4);
    expect(screen.getByAltText('选项 D 配图')).toBeVisible();
  });

  it('五图共存且切换四种排版保留全部图像', () => {
    const props = { figures: [main, ...independent], options, option_media_mode: 'per_option_figures' } as const;
    const { rerender } = render(<QuestionFigureRenderer {...props} />);
    const images = screen.getAllByRole('img');
    expect(images).toHaveLength(5);
    for (const mode of ['inline-4','grid-2','list','auto'] as const) {
      rerender(<QuestionFigureRenderer {...props} option_layout={mode} />);
      expect(screen.getAllByRole('img')).toEqual(images);
      expect(screen.getByRole('list')).toHaveAttribute('data-layout', mode);
    }
  });

  it('小问独立图与同名选项严格分区', () => {
    render(<QuestionFigureRenderer
      parts={[{ id: 'ii', stem: '第二问', option_media_mode: 'per_option_figures' }]}
      figures={[main, ...independent, { ...main, scope: 'part', part_id: 'ii', panel_label: '小问图' },
        { ...independent[0], part_id: 'ii' }]} option_media_mode="per_option_figures" />);
    expect(screen.getAllByRole('img')).toHaveLength(7);
    expect(screen.getAllByAltText('选项 A 配图')).toHaveLength(2);
  });

  it.each(['geometry', 'function_plot', 'number_line', 'coordinate', 'solid_geometry', 'circuit', 'statistical_chart'] as const)(
    '%s 拒绝原卷裁片和位图且待审时不回退', figure_kind => {
      const bad = { ...main, figure_kind, svg_content: undefined, clean_illustration: png, raster_asset_key: 'SECRET' };
      const { container } = render(<QuestionFigureRenderer figures={[
        { ...bad, carrier: 'raster' }, { ...bad, panel_index: 2, carrier: 'pending', svg_content: svg },
      ]} />);
      expect(screen.getAllByText('矢量配图待确认')).toHaveLength(2);
      expect(container.innerHTML).not.toContain('SECRET');
      expect(screen.queryByRole('img')).toBeNull();
    },
  );

  it('只显示明确标为实物插画的干净位图，拒绝活动或空白矢量', () => {
    render(<QuestionFigureRenderer figures={[
      { ...main, carrier: 'raster', figure_kind: 'illustration', svg_content: null, clean_illustration: png },
      { ...main, panel_index: 2, svg_content: svg.replace('<path', '<script/> <path') },
      { ...main, panel_index: 3, svg_content: svg.replace('<path', '<image/> <path') },
      { ...main, panel_index: 4, svg_content: '<svg viewBox="0 0 1 1"/>' },
    ]} />);
    expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,' + png);
    expect(screen.getAllByText('矢量配图待确认')).toHaveLength(3);
  });

  it('拒绝已精简的冗余引用标签与属性（defs/marker/clipPath/linearGradient）', () => {
    render(<QuestionFigureRenderer figures={[
      { ...main, panel_index: 1, svg_content: '<svg viewBox="0 0 50 50"><defs><clipPath id="c"/></defs><path d="M1 1 L10 10"/></svg>' },
      { ...main, panel_index: 2, svg_content: '<svg viewBox="0 0 50 50"><path d="M1 1 L10 10" marker-end="none"/></svg>' },
    ]} />);
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getAllByText('矢量配图待确认')).toHaveLength(2);
  });
});

it('学生题单适配已审核矢量与实物插画，拒绝混入带数学类别的位图', () => {
  const owner = { scope: 'stem', panel_index: 1 };
  const body = (figures: unknown[]) => ({ participant_id: 'p', items: [{ id: 'i', figures }] });
  const [item] = parseStudent(body([{ ...owner, svg }, { ...owner, panel_index: 2, png }]), 'assignment').items;
  render(<QuestionFigureRenderer figures={studentPanels(item)} />);
  const [vector, illustration] = screen.getAllByRole('img');
  expect(decodeURIComponent(vector.getAttribute('src') ?? '')).toContain('xmlns="http://www.w3.org/2000/svg"');
  expect(illustration).toHaveAttribute('src', 'data:image/png;base64,' + png);
  expect(() => parseStudent(body([{ ...owner, png, figure_kind: 'geometry' }]), 'assignment')).toThrow();
});
