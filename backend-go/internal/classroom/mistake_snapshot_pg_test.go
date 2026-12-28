package classroom_test

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
)

func newSnapshotHistory(t *testing.T) (*classroomFixture, *http.Cookie) {
	t.Helper()
	f, student := newMergedHistory(t)
	f.mustExec(`UPDATE questions SET stem_latex='NEW-STEM', options_json='["NEW-OPTION-A","NEW-OPTION-B"]',
      option_layout='list',answer_latex='NEW-ANSWER', analysis_latex='NEW-ANALYSIS' WHERE id='q'`)
	f.mustExec(`INSERT INTO assignments(id,owner_id,class_id,batch_id,title,question_snapshot,created_at,updated_at)
    VALUES('exam','teacher','old','old','试卷',
    '[{"no":"2","stemLatex":"OTHER-STEM"},{"no":"第１题","index":77,"stemLatex":"OLD-STEM",
    "optionsJson":["OLD-OPTION-A","OLD-OPTION-B"],"optionLayout":"grid-2","parts":[],"structuredOptions":[]}]',now(),now())`)
	f.mustExec(`INSERT INTO assignment_submissions(id,assignment_id,student_id,submission_id,state,submitted_at,returned_at,updated_at)
    VALUES('sub','exam','student','old','returned',now(),now(),now())`)
	return f, student
}

func checkSnapshotExport(t *testing.T, f *classroomFixture, student *http.Cookie, query string, want, exclude []string) {
	t.Helper()
	for _, format := range []string{"md", "tex"} {
		rr := f.doJSON("GET", "/api/student/mistakes/export?mistakeIds=merged&format="+format+query, nil, student, nil)
		if rr.Code != 200 {
			t.Fatalf("%s: %d %s", format, rr.Code, rr.Body)
		}
		for _, term := range want {
			if !strings.Contains(rr.Body.String(), term) {
				t.Errorf("%s missing %s: %s", format, term, rr.Body)
			}
		}
		for _, term := range exclude {
			if strings.Contains(rr.Body.String(), term) {
				t.Errorf("%s unexpected %s: %s", format, term, rr.Body)
			}
		}
	}
}

func TestIssue181CompleteHistoryPG(t *testing.T) {
	f, student := newSnapshotHistory(t)
	for _, query := range []string{"questionResultId=old", "source=exam"} {
		rr := f.doJSON("GET", "/api/student/mistakes?"+query, nil, student, nil)
		rows := decodeRec[[]classroom.StudentMistakeView](t, rr)
		if rr.Code != 200 || len(rows) != 1 {
			t.Fatalf("%s: %d %s", query, rr.Code, rr.Body)
		}
		row := rows[0]
		if row.StemSource != "assignment_snapshot" || row.StemLatex != "OLD-STEM" || row.StudentWrongLatex != "work-old" ||
			string(row.OptionsJson) != `["OLD-OPTION-A","OLD-OPTION-B"]` || row.OptionLayout != "grid-2" ||
			string(row.StructuredOptions) != "[]" || string(row.Parts) != "[]" || strings.Contains(rr.Body.String(), "NEW-") {
			t.Fatalf("%s: %s", query, rr.Body)
		}
	}
	want := []string{"OLD-STEM", "OLD-OPTION-A", "OLD-OPTION-B"}
	exclude := []string{"NEW-", "OTHER-STEM", "历史题面不可还原", "work-new"}
	checkSnapshotExport(t, f, student, "&source=exam&includeAnswers=false", want, exclude)
	checkSnapshotExport(t, f, student, "&source=exam&includeAnswers=true", append(want, "work-old"), exclude)
	f.mustExec(`UPDATE batches SET published=false WHERE id='new'`)
	checkSnapshotExport(t, f, student, "", append(want, "work-old"), exclude)
	for _, change := range []string{
		"UPDATE assignment_submissions SET state='graded',returned_at=NULL WHERE id='sub'",
		"UPDATE batches SET published=false WHERE id='old'",
		"DELETE FROM memberships WHERE class_id='old'",
	} {
		f.mustExec(`UPDATE assignment_submissions SET state='returned',returned_at=now() WHERE id='sub'`)
		f.mustExec(`UPDATE batches SET published=true WHERE id='old'`)
		f.mustExec(change)
		for path, code := range map[string]int{"?questionResultId=old": 200, "/export?source=exam&format=md&mistakeIds=merged": 409} {
			rr := f.doJSON("GET", "/api/student/mistakes"+path, nil, student, nil)
			if rr.Code != code || strings.Contains(rr.Body.String(), "OLD-") || strings.Contains(rr.Body.String(), "work-old") {
				t.Fatalf("%s %s: %d %s", change, path, rr.Code, rr.Body)
			}
		}
	}
}

func TestIssue181CompositeSnapshotPG(t *testing.T) {
	f, student := newSnapshotHistory(t)
	f.mustExec(`UPDATE questions SET structured_options='[{"key":"A","contentLatex":"NEW-STRUCTURED"}]',
    parts='[{"id":"new","partNo":"1","stemLatex":"NEW-PART"}]' WHERE id='q'`)
	f.mustExec(`UPDATE assignments SET question_snapshot=jsonb_set(question_snapshot,'{1}',
    '{"no":"1","index":77,"stemLatex":"OLD-STEM","optionLayout":"inline-4","figureKind":"illustration",
      "figureKey":"private/main","answerLatex":"SECRET","structuredOptions":[
      {"key":"B","text":"OLD-STRUCTURED","figureKey":"private/option","answerLatex":"SECRET"}],
      "parts":[{"id":"p","no":"(1)","stemLatex":"OLD-PART","figureKey":"private/part","analysisLatex":"SECRET",
      "optionLayout":"grid-2","structuredOptions":[{"key":"A","text":"OLD-NESTED","figureKey":"private/nested"}]},
      {"id":"p2","no":"(2)","stemLatex":"OLD-SECOND","optionsJson":["OLD-PLAIN"],"optionLayout":"list"}]}') WHERE id='exam'`)
	want := []string{"OLD-STEM", "OLD-STRUCTURED", "OLD-PART", "OLD-NESTED", "OLD-SECOND", "OLD-PLAIN", "work-old"}
	exclude := []string{"NEW-", "SECRET", "private/", "figureKey", "figureImageKey", "历史题面不可还原"}
	for _, show := range []bool{false, true} {
		f.mustExec(`UPDATE batches SET show_answers=$1 WHERE id='old'`, show)
		rr := f.doJSON("GET", "/api/student/mistakes?source=exam", nil, student, nil)
		rows := decodeRec[[]classroom.StudentMistakeView](t, rr)
		if rr.Code != 200 || len(rows) != 1 || rows[0].OptionLayout != "inline-4" || rows[0].FigureKind != "illustration" {
			t.Fatal(rr.Body)
		}
		for _, term := range want {
			if !strings.Contains(rr.Body.String(), term) {
				t.Fatalf("missing %s: %s", term, rr.Body)
			}
		}
		for _, term := range exclude {
			if strings.Contains(rr.Body.String(), term) {
				t.Fatalf("leaked %s: %s", term, rr.Body)
			}
		}
		var parts []struct {
			PartNo, OptionLayout, FigureImageURL string
			StructuredOptions                    []struct{ Key, ContentLatex, FigureImageURL string }
		}
		if err := json.Unmarshal(rows[0].Parts, &parts); err != nil || len(parts) != 2 || parts[0].PartNo != "(1)" ||
			parts[0].OptionLayout != "grid-2" || len(parts[0].StructuredOptions) != 1 || parts[0].StructuredOptions[0].ContentLatex != "OLD-NESTED" {
			t.Fatal(rr.Body)
		}
		const base = "/api/student/assignments/exam/snapshot-figures/1"
		if !show && strings.Contains(rr.Body.String(), "/snapshot-figures/") {
			t.Fatal(rr.Body)
		}
		for _, key := range []string{"main", "option", "part", "nested"} {
			if err := f.store.Put(context.Background(), "private/"+key, append(bytes.Clone(tinyPNG), key...)); err != nil {
				t.Fatal(err)
			}
		}
		if show {
			if rows[0].FigureImageURL == nil || *rows[0].FigureImageURL != base || !strings.Contains(string(rows[0].StructuredOptions), base+"?optionKey=B") ||
				parts[0].FigureImageURL != base+"?partId=p" || parts[0].StructuredOptions[0].FigureImageURL != base+"?optionKey=A&partId=p" {
				t.Fatal(rr.Body)
			}
			image := f.doJSON("GET", parts[0].StructuredOptions[0].FigureImageURL, nil, student, nil)
			if image.Code != 200 || image.Body.String() != string(tinyPNG)+"nested" {
				t.Fatalf("nested image: %d", image.Code)
			}
		}
		checkSnapshotExport(t, f, student, "&source=exam", want, exclude)
		for _, format := range []string{"md_zip", "tex_zip"} {
			rr := f.doJSON("GET", "/api/student/mistakes/export?source=exam&mistakeIds=merged&format="+format, nil, student, nil)
			zipFile, err := zip.NewReader(bytes.NewReader(rr.Body.Bytes()), int64(rr.Body.Len()))
			if rr.Code != 200 || err != nil {
				t.Fatalf("%s: %d %v %s", format, rr.Code, err, rr.Body)
			}
			images := map[string]bool{}
			for _, entry := range zipFile.File {
				if !strings.HasSuffix(entry.Name, ".png") {
					continue
				}
				r, err := entry.Open()
				if err != nil {
					t.Fatal(err)
				}
				data, err := io.ReadAll(r)
				_ = r.Close()
				if err != nil {
					t.Fatal(err)
				}
				images[string(bytes.TrimPrefix(data, tinyPNG))] = true
			}
			if !show && len(images) > 0 || show && (!images["main"] || !images["part"] || !images["option"] || !images["nested"]) {
				t.Fatalf("%s show=%v unexpected snapshot media %v", format, show, images)
			}
		}
	}
}

func TestIssue181WholeQuestionFallbackPG(t *testing.T) {
	f, student := newSnapshotHistory(t)
	f.mustExec(`UPDATE mistakes SET stem_latex='STALE-CACHED-STEM' WHERE id='merged'`)
	for name, raw := range map[string]any{
		"missing":        nil,
		"duplicate":      `[{"no":"1","stemLatex":"OLD-STEM"},{"no":"第１题","stemLatex":"AMBIGUOUS"}]`,
		"invalidOptions": `[{"no":"1","stemLatex":"OLD-STEM","optionsJson":[{}]}]`,
		"invalidPart":    `[{"no":"1","stemLatex":"OLD-STEM","parts":[{"id":"p","no":"1"}]}]`,
		"invalidLayout":  `[{"no":"1","stemLatex":"OLD-STEM","optionLayout":"unknown"}]`,
		"unsafeVector":   `[{"no":"1","stemLatex":"OLD-STEM","figureKind":"geometry","figureKey":"private/crop"}]`,
	} {
		t.Run(name, func(t *testing.T) {
			f.mustExec(`UPDATE assignments SET question_snapshot=$1::jsonb WHERE id='exam'`, raw)
			rr := f.doJSON("GET", "/api/student/mistakes?source=exam", nil, student, nil)
			rows := decodeRec[[]classroom.StudentMistakeView](t, rr)
			if rr.Code != 200 || len(rows) != 1 || rows[0].StemSource != "current_mistake" || rows[0].StemLatex != "NEW-STEM" ||
				string(rows[0].OptionsJson) != `["NEW-OPTION-A","NEW-OPTION-B"]` ||
				rows[0].OptionLayout != "list" || strings.Contains(rr.Body.String(), "OLD-") {
				t.Fatal(rr.Body)
			}
			checkSnapshotExport(t, f, student, "&source=exam", []string{"历史题面不可还原", "NEW-STEM", "NEW-OPTION-A", "NEW-OPTION-B"}, []string{"STALE", "OLD-", "AMBIGUOUS", "private/"})
		})
	}
}

func TestIssue181VectorMediaPG(t *testing.T) {
	f, student := newSnapshotHistory(t)
	f.mustExec(`UPDATE batches SET show_answers=true WHERE id='old'`)
	f.mustExec(`UPDATE assignments SET question_snapshot='[{
      "no":"1","stemLatex":"OLD-STEM","figureKind":"geometry","figureKey":"private/evidence",
      "figureSvg":"<svg><text>OLD-VECTOR</text><script>SECRET</script></svg>",
      "parts":[{"id":"part","no":"1","stemLatex":"OLD-PART","structuredOptions":[
        {"key":"A","text":"OLD-NESTED","figureKey":"private/crop","figureSvg":"<svg><text>OLD-OPTION-FIG</text></svg>"}]}]
    }]'`)
	for _, path := range []string{"?questionResultId=old", "/export?format=md&source=exam&mistakeIds=merged"} {
		rr := f.doJSON("GET", "/api/student/mistakes"+path, nil, student, nil)
		body := rr.Body.String()
		if rr.Code != 200 || !strings.Contains(body, "OLD-VECTOR") || !strings.Contains(body, "OLD-OPTION-FIG") {
			t.Fatalf("%s %d: %s", path, rr.Code, body)
		}
		for _, term := range []string{"NEW-", "SECRET", "private/", "snapshot-figures"} {
			if strings.Contains(body, term) {
				t.Fatalf("%s leaked %s: %s", path, term, body)
			}
		}
	}
}
