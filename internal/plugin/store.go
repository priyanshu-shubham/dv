package plugin

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	"dv/internal/store"
)

// Store is a plugin's documents, each a JSON value under a key in a named
// collection. SQLite rather than a JSON file: the hub, a lone dv and the
// agents writing through them all write it at once, and a fetch rewriting
// hundreds of items must not lose the page's edit made meanwhile.
type Store struct {
	db *sql.DB
}

// Doc is one stored value.
type Doc struct {
	Key     string          `json:"key"`
	Value   json.RawMessage `json:"value"`
	Updated int64           `json:"updated"` // Unix milliseconds
}

// Query narrows and orders a collection's list. Where's fields are matched
// for equality; a dotted field reaches into nested objects.
type Query struct {
	Where map[string]any
	Order string // a field, "key" or "updated" (the default)
	Desc  bool
	Limit int
}

var (
	storesMu sync.Mutex
	stores   = map[string]*Store{}

	validCollection = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	validField      = regexp.MustCompile(`^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$`)
)

const schema = `
CREATE TABLE IF NOT EXISTS docs (
	collection TEXT NOT NULL,
	key TEXT NOT NULL,
	value TEXT NOT NULL,
	updated INTEGER NOT NULL,
	PRIMARY KEY (collection, key)
);
CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, n INTEGER NOT NULL);
`

// Open is the store of plugin id, made the first time.
func Open(id string) (*Store, error) {
	if !validID.MatchString(id) {
		return nil, fmt.Errorf("no plugin %q", id)
	}
	storesMu.Lock()
	defer storesMu.Unlock()
	if s := stores[id]; s != nil {
		return s, nil
	}
	dir, err := store.DataDir()
	if err != nil {
		return nil, err
	}
	dir = filepath.Join(dir, "plugins")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	s, err := openAt(filepath.Join(dir, id+".db"))
	if err != nil {
		return nil, err
	}
	stores[id] = s
	return s, nil
}

func openAt(path string) (*Store, error) {
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(path)+"?_pragma=busy_timeout(10000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)")
	if err != nil {
		return nil, err
	}
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return &Store{db: db}, nil
}

func checkCollection(c string) error {
	if !validCollection.MatchString(c) {
		return fmt.Errorf("%q is not a collection name: up to 64 letters, digits, - and _", c)
	}
	return nil
}

func checkKey(k string) error {
	if k == "" || len(k) > 512 {
		return errors.New("a key is 1 to 512 bytes")
	}
	return nil
}

func checkValue(v json.RawMessage) (string, error) {
	if !json.Valid(v) {
		return "", errors.New("the value isn't JSON")
	}
	var b bytes.Buffer
	if err := json.Compact(&b, v); err != nil {
		return "", err
	}
	return b.String(), nil
}

func now() int64 { return time.Now().UnixMilli() }

// List is a collection's documents as q picks them.
func (s *Store) List(collection string, q Query) ([]Doc, error) {
	if err := checkCollection(collection); err != nil {
		return nil, err
	}
	where := []string{"collection = ?"}
	args := []any{collection}
	for field, want := range q.Where {
		if !validField.MatchString(field) {
			return nil, fmt.Errorf("%q is not a field to match", field)
		}
		path := "$." + field
		switch v := want.(type) {
		case nil:
			where = append(where, "json_extract(value, ?) IS NULL")
			args = append(args, path)
		case bool:
			where = append(where, "json_extract(value, ?) = ?")
			args = append(args, path, map[bool]int{false: 0, true: 1}[v])
		case string, float64, int, int64, json.Number:
			where = append(where, "json_extract(value, ?) = ?")
			args = append(args, path, v)
		default:
			return nil, fmt.Errorf("%s: only a string, number, true, false or null can be matched", field)
		}
	}
	order := "updated"
	switch {
	case q.Order == "" || q.Order == "updated":
	case q.Order == "key":
		order = "key"
	case validField.MatchString(q.Order):
		order = "json_extract(value, ?)"
	default:
		return nil, fmt.Errorf("%q is not a field to order by", q.Order)
	}
	query := "SELECT key, value, updated FROM docs WHERE " + strings.Join(where, " AND ") + " ORDER BY " + order
	if order == "json_extract(value, ?)" {
		args = append(args, "$."+q.Order)
	}
	if q.Desc {
		query += " DESC"
	}
	query += ", key"
	if q.Limit > 0 {
		query += " LIMIT ?"
		args = append(args, q.Limit)
	}
	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	docs := []Doc{}
	for rows.Next() {
		var d Doc
		var v string
		if err := rows.Scan(&d.Key, &v, &d.Updated); err != nil {
			return nil, err
		}
		d.Value = json.RawMessage(v)
		docs = append(docs, d)
	}
	return docs, rows.Err()
}

// Get is one document; ok is false when there is none.
func (s *Store) Get(collection, key string) (d Doc, ok bool, err error) {
	if err := checkCollection(collection); err != nil {
		return d, false, err
	}
	var v string
	err = s.db.QueryRow("SELECT key, value, updated FROM docs WHERE collection = ? AND key = ?", collection, key).Scan(&d.Key, &v, &d.Updated)
	if errors.Is(err, sql.ErrNoRows) {
		return d, false, nil
	}
	d.Value = json.RawMessage(v)
	return d, err == nil, err
}

// Item is one document in a write of many.
type Item struct {
	Key   string          `json:"key"`
	Value json.RawMessage `json:"value"`
}

// Write puts items in a collection in one go: each replaces what is under
// its key, or with merge is merged into it as a JSON merge patch (RFC 7396),
// keeping fields the item does not mention. With replace, documents not in
// items are deleted, so the collection ends up as items say.
func (s *Store) Write(collection string, items []Item, merge, replace bool) error {
	if err := checkCollection(collection); err != nil {
		return err
	}
	values := make([]string, len(items))
	for i, it := range items {
		if err := checkKey(it.Key); err != nil {
			return fmt.Errorf("item %d: %w", i+1, err)
		}
		v, err := checkValue(it.Value)
		if err != nil {
			return fmt.Errorf("item %d (%s): %w", i+1, it.Key, err)
		}
		values[i] = v
	}
	return s.tx(func(tx *sql.Tx) error {
		at := now()
		for i, it := range items {
			var err error
			if merge {
				_, err = tx.Exec(`INSERT INTO docs (collection, key, value, updated) VALUES (?, ?, json_patch('{}', ?), ?)
					ON CONFLICT (collection, key) DO UPDATE SET value = json_patch(value, excluded.value), updated = excluded.updated`,
					collection, it.Key, values[i], at)
			} else {
				_, err = tx.Exec(`INSERT INTO docs (collection, key, value, updated) VALUES (?, ?, ?, ?)
					ON CONFLICT (collection, key) DO UPDATE SET value = excluded.value, updated = excluded.updated`,
					collection, it.Key, values[i], at)
			}
			if err != nil {
				return fmt.Errorf("%s: %w", it.Key, err)
			}
		}
		if !replace {
			return nil
		}
		keys, _ := json.Marshal(keysOf(items))
		_, err := tx.Exec("DELETE FROM docs WHERE collection = ? AND key NOT IN (SELECT value FROM json_each(?))", collection, string(keys))
		return err
	})
}

func keysOf(items []Item) []string {
	keys := make([]string, len(items))
	for i, it := range items {
		keys[i] = it.Key
	}
	return keys
}

// Delete removes one document, or the whole collection given no key.
func (s *Store) Delete(collection, key string) error {
	if err := checkCollection(collection); err != nil {
		return err
	}
	return s.tx(func(tx *sql.Tx) error {
		var err error
		if key == "" {
			_, err = tx.Exec("DELETE FROM docs WHERE collection = ?", collection)
		} else {
			_, err = tx.Exec("DELETE FROM docs WHERE collection = ? AND key = ?", collection, key)
		}
		return err
	})
}

// Changes counts the writes ever made, in any process, for a page to tell
// that it has something new to read.
func (s *Store) Changes() (int64, error) {
	var n int64
	err := s.db.QueryRow("SELECT n FROM meta WHERE name = 'changes'").Scan(&n)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return n, err
}

func (s *Store) tx(f func(*sql.Tx) error) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := f(tx); err != nil {
		return err
	}
	if _, err := tx.Exec("INSERT INTO meta (name, n) VALUES ('changes', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1"); err != nil {
		return err
	}
	return tx.Commit()
}
