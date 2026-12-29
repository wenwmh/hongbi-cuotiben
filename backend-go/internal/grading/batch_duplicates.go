package grading

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type duplicateSubmissionProfile struct {
	id          string
	studentID   string
	studentName string
	label       string
	pages       []duplicatePageOccurrence
	hashCounts  map[string]int
}

type duplicatePageOccurrence struct {
	pageIndex int
	sha256    string
}

func buildBatchDuplicatePages(rows []sqlcgen.ListSubmissionAssetHashesByBatchIDRow) BatchDuplicatePagesView {
	profilesByID := make(map[string]*duplicateSubmissionProfile)
	submissionsByHash := make(map[string][]string)
	for _, row := range rows {
		if row.StudentID == nil || *row.StudentID == "" {
			continue
		}
		profile := profilesByID[row.SubmissionID]
		if profile == nil {
			profile = &duplicateSubmissionProfile{
				id: row.SubmissionID, studentID: *row.StudentID,
				studentName: row.StudentName, label: row.Label,
				hashCounts: make(map[string]int),
			}
			profilesByID[row.SubmissionID] = profile
		}
		profile.pages = append(profile.pages, duplicatePageOccurrence{
			pageIndex: int(row.PageIndex), sha256: row.Sha256,
		})
		profile.hashCounts[row.Sha256]++
		submissionsByHash[row.Sha256] = appendUnique(submissionsByHash[row.Sha256], row.SubmissionID)
	}

	profiles := make([]*duplicateSubmissionProfile, 0, len(profilesByID))
	for _, profile := range profilesByID {
		sort.Slice(profile.pages, func(i, j int) bool {
			if profile.pages[i].pageIndex != profile.pages[j].pageIndex {
				return profile.pages[i].pageIndex < profile.pages[j].pageIndex
			}
			return profile.pages[i].sha256 < profile.pages[j].sha256
		})
		profiles = append(profiles, profile)
	}

	profilesBySignature := make(map[string][]*duplicateSubmissionProfile)
	for _, profile := range profiles {
		profilesBySignature[profileSignature(profile)] = append(profilesBySignature[profileSignature(profile)], profile)
	}

	groupIDBySubmission := make(map[string]string)
	groups := make([]DuplicatePageGroupView, 0)
	signatures := make([]string, 0, len(profilesBySignature))
	for signature := range profilesBySignature {
		signatures = append(signatures, signature)
	}
	sort.Strings(signatures)
	for _, signature := range signatures {
		members := profilesBySignature[signature]
		if !hasMultipleStudents(members) {
			continue
		}
		groupID := "full:" + shortDigest(signature)
		group := DuplicatePageGroupView{ID: groupID, Kind: "full_duplicate"}
		for _, profile := range members {
			groupIDBySubmission[profile.id] = groupID
			for _, page := range profile.pages {
				group.Entries = append(group.Entries, duplicateEntry(profile, page))
			}
		}
		sortDuplicateEntries(group.Entries)
		groups = append(groups, group)
	}

	hashes := make([]string, 0, len(submissionsByHash))
	for hash := range submissionsByHash {
		hashes = append(hashes, hash)
	}
	sort.Strings(hashes)
	for _, hash := range hashes {
		submissionIDs := submissionsByHash[hash]
		members := make([]*duplicateSubmissionProfile, 0, len(submissionIDs))
		for _, id := range submissionIDs {
			if profile := profilesByID[id]; profile != nil {
				members = append(members, profile)
			}
		}
		if !hasMultipleStudents(members) || fullyCoveredByOneFullGroup(members, groupIDBySubmission) {
			continue
		}
		group := DuplicatePageGroupView{
			ID: "partial:" + shortDigest(hash), Kind: "partial_duplicate",
		}
		for _, profile := range members {
			for _, page := range profile.pages {
				if page.sha256 == hash {
					group.Entries = append(group.Entries, duplicateEntry(profile, page))
				}
			}
		}
		sortDuplicateEntries(group.Entries)
		groups = append(groups, group)
	}

	if groups == nil {
		groups = []DuplicatePageGroupView{}
	}
	return BatchDuplicatePagesView{Groups: groups}
}

func profileSignature(profile *duplicateSubmissionProfile) string {
	hashes := make([]string, 0, len(profile.pages))
	for _, page := range profile.pages {
		hashes = append(hashes, page.sha256)
	}
	sort.Strings(hashes)
	return strings.Join(hashes, ":")
}

func hasMultipleStudents(profiles []*duplicateSubmissionProfile) bool {
	if len(profiles) < 2 {
		return false
	}
	studentID := profiles[0].studentID
	for _, profile := range profiles[1:] {
		if profile.studentID != studentID {
			return true
		}
	}
	return false
}

func fullyCoveredByOneFullGroup(profiles []*duplicateSubmissionProfile, groupBySubmission map[string]string) bool {
	groupID := groupBySubmission[profiles[0].id]
	if groupID == "" {
		return false
	}
	for _, profile := range profiles[1:] {
		if groupBySubmission[profile.id] != groupID {
			return false
		}
	}
	return true
}

func duplicateEntry(profile *duplicateSubmissionProfile, page duplicatePageOccurrence) DuplicatePageEntryView {
	return DuplicatePageEntryView{
		SubmissionID: profile.id, StudentID: profile.studentID,
		StudentName: profile.studentName, Label: profile.label,
		PageIndex: page.pageIndex, SHA256Prefix: page.sha256[:12],
	}
}

func sortDuplicateEntries(entries []DuplicatePageEntryView) {
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].StudentName != entries[j].StudentName {
			return entries[i].StudentName < entries[j].StudentName
		}
		if entries[i].SubmissionID != entries[j].SubmissionID {
			return entries[i].SubmissionID < entries[j].SubmissionID
		}
		if entries[i].PageIndex != entries[j].PageIndex {
			return entries[i].PageIndex < entries[j].PageIndex
		}
		return entries[i].SHA256Prefix < entries[j].SHA256Prefix
	})
}

func appendUnique(items []string, value string) []string {
	for _, item := range items {
		if item == value {
			return items
		}
	}
	return append(items, value)
}

func shortDigest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:6])
}

// DuplicateWarning runs under the batch lock, after updating hashes but before
// queueing. Exclude unrelated collisions already accepted on previous runs.
func DuplicateWarning(ctx context.Context, tx pgx.Tx, batchID string, targets []string) (string, error) {
	if len(targets) == 0 {
		return "", nil
	}
	rows, err := sqlcgen.New(tx).ListSubmissionAssetHashesByBatchID(ctx, batchID)
	if err != nil {
		return "", err
	}
	selected := make(map[string]bool, len(targets))
	for _, id := range targets {
		selected[id] = true
	}
	seen := make(map[string]bool)
	var collisions []string
	for _, group := range buildBatchDuplicatePages(rows).Groups {
		relevant := false
		for _, entry := range group.Entries {
			if selected[entry.SubmissionID] {
				relevant = true
				break
			}
		}
		if !relevant {
			continue
		}
		for _, entry := range group.Entries {
			if seen[entry.SubmissionID] {
				continue
			}
			seen[entry.SubmissionID] = true
			collisions = append(collisions, fmt.Sprintf("%s（%s，第 %d 页）", entry.StudentName, entry.Label, entry.PageIndex))
		}
	}
	if len(collisions) == 0 {
		return "", nil
	}
	return "跨学生重复原卷：" + strings.Join(collisions, "、") + "。请核对并更换重复文件。确认共用并继续批改？（allowDuplicates=true）", nil
}

func checkDuplicateSubmissions(ctx context.Context, tx pgx.Tx, batchID string, targets []string, allowed bool) error {
	if allowed {
		return nil
	}
	message, err := DuplicateWarning(ctx, tx, batchID, targets)
	if err != nil {
		return err
	}
	if message != "" {
		return errConflict(message)
	}
	return nil
}
