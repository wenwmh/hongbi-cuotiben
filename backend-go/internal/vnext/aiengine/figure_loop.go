package aiengine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
)

type PanelTask struct{ Revision, Run, Unit string }
type FigureCommand struct {
	PanelTask
	service.Decision
	Instruction, SVG string
}
type FigureResult struct {
	State, CardID, Published, Reason string
	Version, Rounds                  int
}
type panelData struct {
	PanelTask
	ID, Tenant, Batch, Question, Text, State, Published, Approval string
	Version                                                       int32
	Spec                                                          Panel
	Candidate                                                     candidate
}

func (e *Engine) Draw(ctx context.Context, a service.Actor, in PanelTask) (FigureResult, error) {
	return e.runPanel(ctx, a, FigureCommand{PanelTask: in})
}

func (e *Engine) DecideFigure(ctx context.Context, a service.Actor, in FigureCommand) (FigureResult, error) {
	if in.Card == "" || in.RequestID == "" || in.Expected <= 0 {
		return FigureResult{}, ErrInvalid
	}
	switch in.Option {
	case "redraw":
		if strings.TrimSpace(in.Instruction) == "" || len(in.Instruction) > 1024 || in.SVG != "" {
			return FigureResult{}, ErrInvalid
		}
	case "upload_svg":
		if in.Instruction != "" || in.SVG == "" {
			return FigureResult{}, ErrInvalid
		}
		if _, err := importSVG(in.SVG); err != nil {
			return FigureResult{}, err
		}
	case "approve_svg", "defer", "resume":
		if in.SVG != "" || in.Instruction != "" {
			return FigureResult{}, ErrInvalid
		}
	default:
		return FigureResult{}, ErrInvalid
	}
	return e.runPanel(ctx, a, in)
}

func (e *Engine) runPanel(ctx context.Context, a service.Actor, in FigureCommand) (FigureResult, error) {
	return e.runPanelOnce(ctx, a, in, false)
}
func (e *Engine) runPanelOnce(ctx context.Context, a service.Actor, in FigureCommand, strict bool) (FigureResult, error) {
	var p panelData
	var t *task
	var done bool
	var out FigureResult
	var src slice
	var evidenceErr error
	id := hash("draw", in.PanelTask)
	if in.Card != "" {
		id = hash("decide", a, in.RequestID)
	}
	_, err := e.domain.AICommand(ctx, a, "", func(c service.AITransaction) error {
		var err error
		p, err = loadPanel(ctx, c, in.PanelTask)
		if err != nil {
			return err
		}
		t = e.task(a, p.Batch, p.Question, id)
		done, err = t.claim(ctx, c.Tx(), hash(in), &out)
		if err != nil || done {
			return err
		}
		if err = checkCommand(ctx, c, p, in); err != nil {
			return err
		}
		if in.Option == "defer" || in.Option == "resume" {
			return nil
		}
		src, evidenceErr = readSlice(ctx, c.Tx(), a.Tenant, "", p.Revision, p.Unit, p.Spec.Region)
		if evidenceErr != nil && !errors.Is(evidenceErr, ErrEvidence) {
			return evidenceErr
		}
		if in.Option == "approve_svg" {
			if evidenceErr != nil || p.Candidate.Evidence != src.coverage || !e.verified(p, p.Candidate) {
				return ErrReview
			}
		}
		return nil
	})
	if done && strict {
		return FigureResult{}, ErrStale
	}
	if err != nil || done {
		return out, err
	}
	previous := p.Version
	switch in.Option {
	case "defer", "resume":
		// Only the decision state changes.
	case "approve_svg":
		p.State = "approved"
	default:
		if in.Card != "" {
			p.Version++
		}
		p.State = "pending"
		if t.interrupted {
			p.Candidate = candidate{Source: p.Candidate.Source, Failure: "上次绘制中断，请确认后重绘"}
		} else if evidenceErr != nil {
			p.Candidate = candidate{Failure: "请补充原图证据"}
		} else {
			p.Candidate, out.Rounds, err = t.generate(ctx, p, src, in)
			if err != nil {
				return FigureResult{}, err
			}
			if in.Option == "" && slices.Contains(e.cfg.AutoKinds, p.Spec.Kind) && e.verified(p, p.Candidate) {
				p.State = "approved"
			}
		}
	}
	out.State, out.Version, out.Reason = p.State, int(p.Version), p.Candidate.Failure
	_, err = e.domain.AICommand(ctx, a, "", func(c service.AITransaction) error {
		live, err := loadPanel(ctx, c, in.PanelTask)
		if err != nil {
			return err
		}
		if live.Version != previous || live.Text != p.Text || hash(live.Spec) != hash(p.Spec) {
			return ErrStale
		}
		if err = checkCommand(ctx, c, live, in); err != nil {
			return err
		}
		if in.Option == "approve_svg" && (!e.verified(live, live.Candidate) || live.Candidate.Gate2 != p.Candidate.Gate2) {
			return ErrReview
		}
		if err = t.storePanel(ctx, c, p, in, &out); err != nil {
			return err
		}
		return t.finish(ctx, c.Tx(), out)
	})
	if err != nil {
		return FigureResult{}, err
	}
	return out, nil
}

func (t *task) generate(ctx context.Context, p panelData, src slice, in FigureCommand) (candidate, int, error) {
	original, err := encode(src.raw)
	if err != nil {
		return candidate{Failure: "原图过大，请重新定位"}, 0, nil
	}
	previous := p.Candidate
	var latest []byte
	attempts := 3
	if in.Option != "" {
		attempts = 1
	}
	var lastFailure string
	for round := 1; round <= attempts; round++ {
		v := candidate{Evidence: src.coverage, Job: t.id, Source: previous.Source}
		key := fmt.Sprint(round)
		stage := "generate"
		if in.Option == "upload_svg" {
			v.Source, err = importSVG(in.SVG)
		} else {
			v.Source, err = t.drawCode(ctx, key, p, original, latest, src, previous, in.Instruction)
		}
		if err == nil {
			stage = "render"
			latest, err = t.render(ctx, key, p.Spec, &v)
		}
		if err == nil {
			stage = "critic"
			err = t.critique(ctx, key, p, src.raw, latest, &v)
		}
		if ctx.Err() != nil {
			return candidate{}, 0, ctx.Err()
		}
		if errors.Is(err, ErrStale) {
			return candidate{}, 0, err
		}
		if err != nil && v.Failure == "" {
			v.Failure = blockedReason(err)
		}
		if errSave := t.saveRound(ctx, p, round, v); errSave != nil {
			return candidate{}, 0, errSave
		}
		if t.verified(p, v) || errors.Is(err, ErrBudget) || errors.Is(err, ErrUnavailable) || err != nil && lastFailure == stage {
			return v, round, nil
		}
		lastFailure = ""
		if err != nil {
			lastFailure = stage
		}
		previous = v
	}
	return previous, attempts, nil
}

func blockedReason(err error) string {
	switch {
	case errors.Is(err, ErrBudget):
		return "本次复核额度已用完"
	case errors.Is(err, ErrUnavailable):
		return "图像通道不可用"
	case errors.Is(err, ErrEvidence):
		return "证据不完整"
	default:
		return "尚未获得有效复核凭证"
	}
}

func (t *task) drawCode(ctx context.Context, key string, p panelData, original, latest []byte, src slice, prev candidate, hint string) (string, error) {
	prompt := fmt.Sprintf("用受限 hb_draw Canvas() 复现印刷图，仅绘制此面板。禁止补答案或手写线。题干：%s\n区域0 page_id=%s 标签=%q 面板=%q。上一版源码：%s\n修正：%s\n教师要求：%s",
		p.Text, p.Spec.Page, p.Spec.Labels, p.Spec.Label, prev.Source, prev.Failure, hint)
	images := [][]byte{original}
	if latest != nil {
		images = append(images, latest)
	}
	var result struct{ Code string }
	def := tool(draw, "提交完整受限 Python 源码，可用 c=Canvas()、c.point(x,y,label)、c.segment(p1,p2)、c.circle(center,radius)、c.text(x,y,s)", map[string]string{"code": "string"})
	err := t.ask(ctx, key+".code", t.cfg.Generator, Turn{Role: draw, Prompt: prompt, Images: images, Tools: []agent.ToolDef{def}}, []slice{src}, &result)
	if err != nil {
		return prev.Source, err
	}
	if len(result.Code) > 32768 || strings.TrimSpace(result.Code) == "" {
		return prev.Source, ErrInvalid
	}
	return result.Code, nil
}

func (t *task) saveRound(ctx context.Context, p panelData, round int, v candidate) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	tag, err := t.pool.Exec(ctx, `INSERT INTO ai_draws SELECT tenant_id,$4,$5,$6,$7,$8,job
 FROM ai_jobs WHERE tenant_id=$1 AND job=$2 AND lease=$3 AND expires>clock_timestamp() AND result IS NULL`,
		p.Tenant, t.id, t.lease, p.Revision, p.ID, p.Version, round, b)
	if err == nil && tag.RowsAffected() != 1 {
		return ErrStale
	}
	return err
}
