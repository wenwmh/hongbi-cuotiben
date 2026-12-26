package aiengine

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
)

// The caller supplies a frozen evidence manifest, never a score, standard,
// student ID or provider history. All leaves get an independent read.
type GradeTask struct {
	Assessment, Attempt, Run, Leaf string
	StandardRevision, Expected     int32
	Regions                        []Region
	Objective, Edited, MultiStep   bool
}
type Choice struct {
	Key, Outcome string
	Earned       *int32
}
type GradeResult struct {
	service.Receipt
	Reason, ReviewReceipt string
	Choices               []Choice
}

type standard struct {
	Item, Stem, Answer string
	Revision           int32
	Max                *int32
}
type reading struct {
	Answer     string `json:"answer"`
	Readable   bool   `json:"readable"`
	Complete   bool   `json:"complete"`
	Confidence int    `json:"confidence"`
}
type mark struct {
	Outcome string `json:"outcome"`
	Units   int32  `json:"units"`
}
type proposal struct {
	reading
	mark
}
type judgment struct {
	mark
	Certain    bool   `json:"certain"`
	Sound      bool   `json:"standard_valid"`
	Repeatable bool   `json:"repeatable"`
	Reason     string `json:"reason"`
}
type audit struct {
	First                                proposal
	Blind                                reading
	Check                                judgment
	Generator, Critic, Reason, Signature string
	Choices                              []Choice
}

func (r reading) clear() bool {
	return r.Readable && r.Complete && r.Confidence >= 90 && r.Confidence <= 100 && strings.TrimSpace(r.Answer) != ""
}
func (m mark) choice(key string, maxUnits *int32) (Choice, bool) {
	x := Choice{Key: key, Outcome: m.Outcome}
	if maxUnits == nil {
		return x, m.Units == 0 && (m.Outcome == "correct" || m.Outcome == "wrong" || m.Outcome == "partial")
	}
	x.Earned = &m.Units
	switch m.Outcome {
	case "correct":
		return x, m.Units == *maxUnits
	case "wrong":
		return x, m.Units == 0
	case "partial":
		return x, m.Units > 0 && m.Units < *maxUnits
	}
	return x, false
}

func readDef(role string) agent.ToolDef {
	fields := map[string]string{"answer": "string", "readable": "boolean", "complete": "boolean", "confidence": "integer"}
	desc := "独立读出最终作答和步骤。是否可辨、证据是否完整、把握度 0 到 100。"
	if role == initial {
		fields["outcome"], fields["units"] = "string", "integer"
		desc += "按标准提议 correct/wrong/partial/unreadable，分值为整数单位，无分值填 0。"
	}
	return tool(role, desc, fields)
}

type grading struct {
	*task
	in       GradeTask
	target   service.Target
	std      standard
	parts    []slice
	evidence []coverage
	audit    audit
}

func (g *grading) recheck(ctx context.Context) error {
	images, err := sheets(g.parts, 2)
	if err != nil {
		return err
	}
	var prompt strings.Builder
	fmt.Fprintf(&prompt, "题目：%s\n依次从上到下检查所有区域，保留涂改、续页和作图证据。\n", g.std.Stem)
	for i, s := range g.parts {
		fmt.Fprintf(&prompt, "%d page_id=%s %s\n", i, s.Page, s.Kind)
	}
	limit := "无分值"
	if g.std.Max != nil {
		limit = fmt.Sprintf("满分 %d 单位", *g.std.Max)
	}
	criteria := fmt.Sprintf("\n冻结标准：%s，%s。", g.std.Answer, limit)
	a := &g.audit
	first := Turn{Role: initial, Prompt: prompt.String() + criteria, Images: images, Tools: []agent.ToolDef{readDef(initial)}}
	if err = g.ask(ctx, "first", g.cfg.Generator, first, g.parts, &a.First); err != nil {
		return err
	}
	a.Generator = g.cfg.Generator.ID()
	if err = g.freeze(ctx, true, a.First); err != nil {
		return err
	}

	// No prior judgment, answer key, history or grader rationale on this turn.
	second := Turn{Role: blind, Prompt: prompt.String(), Images: images, Tools: []agent.ToolDef{readDef(blind)}}
	if err = g.ask(ctx, "blind", g.cfg.Critic, second, g.parts, &a.Blind); err != nil {
		return err
	}
	a.Critic = g.cfg.Critic.ID()
	if err = g.freeze(ctx, false, a.Blind); err != nil {
		return err
	}
	if !a.Blind.Readable || !a.First.Readable || !a.Blind.Complete || !a.First.Complete {
		return ErrEvidence
	}
	def := tool(recheck, "按冻结标准复核 correct/wrong/partial/unreadable，整数单位，无分值填 0。核验标准与步骤、定义域、精度、增根漏解、涂改及跨页完整性；存疑必须填 false 并注明依据。",
		map[string]string{"outcome": "string", "units": "integer", "certain": "boolean", "standard_valid": "boolean", "repeatable": "boolean", "reason": "string"})
	compare := fmt.Sprintf("\n冻结独立读数 %q。初判读数 %q，初判 %s %d。", a.Blind.Answer, a.First.Answer, a.First.Outcome, a.First.Units)
	third := Turn{Role: recheck, Prompt: prompt.String() + criteria + compare, Images: images, Tools: []agent.ToolDef{def}}
	if err = g.ask(ctx, "compare", g.cfg.Critic, third, g.parts, &a.Check); err != nil {
		return err
	}
	return g.evaluate(ctx)
}

var letter = regexp.MustCompile(`^[A-H]$`)
var numeric = regexp.MustCompile(`^-?[0-9]{1,12}([.][0-9]{1,9}|/[1-9][0-9]{0,8})?$`)

// Corrections require a reproducible tie-breaker. Equivalence of general
// symbolic expressions alone cannot establish a proof or method marks.
func (g *grading) evaluate(ctx context.Context) error {
	a := &g.audit
	first, ok1 := a.First.mark.choice("confirm", g.std.Max)
	second, ok2 := a.Check.mark.choice("alternate", g.std.Max)
	if !ok1 || !ok2 || !a.Check.Sound || !a.Check.Certain || !a.Check.Repeatable || strings.TrimSpace(a.Check.Reason) == "" {
		return ErrReview
	}
	if !a.Blind.clear() || !a.First.clear() || a.Blind.Answer != a.First.Answer {
		if a.First.clear() && a.Blind.clear() {
			a.Choices = []Choice{first}
			if a.First.mark != a.Check.mark {
				a.Choices = append(a.Choices, second)
			}
		}
		return ErrReview
	}
	if g.in.Objective || letter.MatchString(g.std.Answer) || numeric.MatchString(g.std.Answer) {
		ok, err := g.compare(ctx, a.Blind.Answer, g.std.Answer)
		if err != nil {
			return err
		}
		expected := "wrong"
		if ok {
			expected = "correct"
		}
		if second.Outcome != expected {
			return ErrReview
		}
	} else if a.First.mark != a.Check.mark {
		return ErrReview
	}
	if a.First.mark != a.Check.mark && (g.in.MultiStep || g.in.Edited) {
		return ErrReview
	}
	a.Choices = []Choice{second}
	return nil
}

func (g *grading) compare(ctx context.Context, answer, key string) (bool, error) {
	if letter.MatchString(key) && letter.MatchString(answer) {
		return key == answer, nil
	}
	if !numeric.MatchString(key) || !numeric.MatchString(answer) {
		return false, ErrReview
	}
	var equal bool
	err := g.call(ctx, "arithmetic", verify, hash(answer, key), func(c context.Context) (string, int64, error) {
		var err error
		equal, err = g.math(c, answer, key)
		return hash(equal), 0, err
	})
	if err != nil {
		return false, err
	}
	left, ok := new(big.Rat).SetString(answer)
	right, valid := new(big.Rat).SetString(key)
	if !ok || !valid || equal != (left.Cmp(right) == 0) {
		return false, ErrReview
	}
	return equal, nil
}

func (g *grading) judge(ctx context.Context, missing bool) error {
	err := ErrEvidence
	if !missing {
		err = g.recheck(ctx)
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, ErrStale) {
		return err
	}
	a := &g.audit
	if err == nil {
		a.Reason = "独立读数已复核"
		if a.First.mark != a.Check.mark {
			a.Reason = "按独立读数与冻结标准纠正初判"
		}
		a.Signature = g.sealGrade(*a)
		return nil
	}
	a.Reason = blockedReason(err)
	a.Choices = append(a.Choices, Choice{Key: "request_evidence", Outcome: "unreadable"})
	if len(a.Choices) < 3 {
		a.Choices = append(a.Choices, Choice{Key: "manual_review", Outcome: "ungraded"})
	}
	a.Choices = append(a.Choices, Choice{Key: "defer"})
	return nil
}

func (g *grading) sealGrade(a audit) string {
	a.Signature = ""
	return g.sign("grade-v1", g.actor.Tenant, g.id, g.in, g.std, g.evidence, a)
}
