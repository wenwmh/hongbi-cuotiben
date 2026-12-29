package assets

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// PageKey is the only format for new, published page images.
func PageKey(kind, setID string, page int, resolution string) string {
	return fmt.Sprintf("%ss/%s/pages/page-%d-%s.jpg", kind, setID, page, resolution)
}

type Page struct {
	kind, setID   string
	number        int
	full, preview string
}

// LookupPage must be called with an authorized owner and its active render set.
// A render set may differ from the submission ID, including after a regrade.
func LookupPage(ctx context.Context, db sqlcgen.DBTX, kind, ownerID, setID string, number int) (Page, error) {
	p := Page{kind: kind, setID: setID, number: number}
	err := db.QueryRow(ctx, `SELECT full_image_key, preview_image_key FROM document_pages
		WHERE owner_type=$1 AND owner_id=$2 AND page_set_id=$3 AND page_index=$4`,
		kind, ownerID, setID, number).Scan(&p.full, &p.preview)
	if errors.Is(err, pgx.ErrNoRows) {
		return p, nil
	}
	return p, err
}

func (p Page) keys(resolution string, fallback bool) []string {
	var keys []string
	add := func(k string) {
		if k != "" && !slices.Contains(keys, k) {
			keys = append(keys, k)
		}
	}
	addResolution := func(res, recorded string) {
		add(recorded)
		add(PageKey(p.kind, p.setID, p.number, res))
		add(fmt.Sprintf("pages/%s/%s/%d-%s.jpg", p.kind, p.setID, p.number, res))
		if p.kind == "submission" {
			add(fmt.Sprintf("pages/submission/%s/p-%d-%s.jpg", p.setID, p.number, res))
		}
	}
	if resolution == "preview" {
		addResolution("preview", p.preview)
		if fallback {
			addResolution("full", p.full)
		}
	} else {
		addResolution("full", p.full)
		if fallback {
			addResolution("preview", p.preview)
		}
	}
	return keys
}

// Read returns the actual key for ETags and zero-copy crops. Only a missing
// object permits trying the next key, never a storage or byte-budget error.
func (p Page) Read(ctx context.Context, store storage.Store, resolution string, maxBytes int64) (string, []byte, error) {
	return readPageKeys(ctx, store, p.keys(resolution, true), maxBytes)
}

// ReadResolution allows promotion to copy only genuine renditions, never
// persisting a fallback preview as a full-size image.
func (p Page) ReadResolution(ctx context.Context, store storage.Store, resolution string, maxBytes int64) ([]byte, error) {
	_, data, err := readPageKeys(ctx, store, p.keys(resolution, false), maxBytes)
	return data, err
}

func readPageKeys(ctx context.Context, store storage.Store, keys []string, maxBytes int64) (string, []byte, error) {
	for _, key := range keys {
		data, err := store.Get(ctx, key, maxBytes)
		if errors.Is(err, storage.ErrNotFound) {
			continue
		}
		return key, data, err
	}
	return "", nil, storage.ErrNotFound
}

// RetireSubmissionPages captures even superseded renders and nonstandard keys.
// Delete the returned objects only after the owning transaction commits.
func RetireSubmissionPages(ctx context.Context, db sqlcgen.DBTX, ids []string) ([]string, error) {
	rows, err := db.Query(ctx, `DELETE FROM document_pages
		WHERE owner_type='submission' AND owner_id=ANY($1::text[])
		RETURNING page_set_id, page_index, full_image_key, preview_image_key`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var keys []string
	for rows.Next() {
		p := Page{kind: "submission"}
		if err := rows.Scan(&p.setID, &p.number, &p.full, &p.preview); err != nil {
			return nil, err
		}
		keys = append(keys, p.keys("full", true)...)
	}
	return keys, rows.Err()
}

// SubmissionPageKeys also covers renders with no document_pages rows.
func SubmissionPageKeys(setID string, count int) []string {
	var keys []string
	for n := 1; n <= count; n++ {
		p := Page{kind: "submission", setID: setID, number: n}
		keys = append(keys, p.keys("full", true)...)
	}
	return keys
}
