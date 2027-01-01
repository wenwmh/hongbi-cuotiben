// Package history shares assessment-day filtering and attempt visibility across
// the class view, personal mistakes and worksheet exports.
package history

import (
	"errors"
	"net/url"
	"strings"
	"time"
)

type Filter struct {
	Window         string `json:"window"`
	From           string `json:"from"`
	To             string `json:"to"`
	Source         string `json:"source"`
	Topic          string `json:"topic"`
	Mastery        string `json:"mastery"`
	IncludeUndated bool   `json:"includeUndated"`
}

func FromQuery(q url.Values) Filter {
	undated := strings.TrimSpace(q.Get("includeUndated"))
	return Filter{
		Window:         q.Get("window"),
		From:           q.Get("from"),
		To:             q.Get("to"),
		Source:         q.Get("source"),
		Topic:          strings.TrimSpace(q.Get("topic")),
		Mastery:        q.Get("mastery"),
		IncludeUndated: undated == "true" || undated == "1",
	}
}

// Schools supply their own midterm and final boundaries. The quarter default
// follows the school calendar, never upload times or the server's local date.
func (f *Filter) Validate(now time.Time) error {
	switch f.Window {
	case "quarter":
		if f.From == "" && f.To == "" {
			d := now.In(time.FixedZone("CST", 8*3600))
			start := time.Date(d.Year(), 1+3*((d.Month()-1)/3), 1, 0, 0, 0, 0, d.Location())
			f.From, f.To = start.Format(time.DateOnly), start.AddDate(0, 3, 0).Format(time.DateOnly)
		}
	case "", "custom", "midterm", "final":
	default:
		return errors.New("无效的时间窗口")
	}
	if f.Window != "" || f.From != "" || f.To != "" {
		start, e1 := time.Parse(time.DateOnly, f.From)
		end, e2 := time.Parse(time.DateOnly, f.To)
		if e1 != nil || e2 != nil || start.Year() == 0 || !start.Before(end) {
			return errors.New("请提供有效的校历起止日，结束日不计入")
		}
	}
	switch f.Source {
	case "", "all", "daily", "homework", "exit_ticket", "exam":
	default:
		return errors.New("无效的测评来源")
	}
	switch f.Mastery {
	case "", "all", "mastered", "unmastered":
	default:
		return errors.New("无效的掌握状态")
	}
	if len([]rune(f.Topic)) > 200 || strings.ContainsRune(f.Topic, 0) {
		return errors.New("无效考点")
	}
	return nil
}

// RequiresAttempt applies after Validate has resolved any calendar window.
// Mastery belongs to the mistake itself, including personal notes.
func (f Filter) RequiresAttempt() bool {
	return f.From != "" || f.To != "" || f.Topic != "" || (f.Source != "" && f.Source != "all")
}

func (f Filter) MatchMastery(mastered bool) bool {
	return f.Mastery == "" || f.Mastery == "all" || (f.Mastery == "mastered") == mastered
}
