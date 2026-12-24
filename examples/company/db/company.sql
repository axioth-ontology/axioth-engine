-- 지어낸 회사의 사람, 팀, 장비. 실제 사람이나 회사와 관계없다.
CREATE TABLE team (
  id integer PRIMARY KEY,
  name text NOT NULL,
  parent_id integer REFERENCES team (id)
);
CREATE TABLE person (
  id integer PRIMARY KEY,
  name text NOT NULL,
  team_id integer NOT NULL REFERENCES team (id)
);
CREATE TABLE device (
  id integer PRIMARY KEY,
  label text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('laptop', 'tablet', 'printer')),
  user_id integer REFERENCES person (id)
);
COMMENT ON COLUMN team.parent_id IS '윗팀. 없으면 맨 위';
COMMENT ON COLUMN person.team_id IS '바로 속한 팀';
COMMENT ON COLUMN device.user_id IS '쓰는 사람. 없으면 비어 있음';

INSERT INTO team VALUES (1, '제품본부', NULL), (2, '앱팀', 1), (3, '서버팀', 1), (4, '디자인파트', 2), (5, '총무팀', NULL);
INSERT INTO person VALUES (1, '가람', 1), (2, '나래', 2), (3, '다온', 3), (4, '라온', 4), (5, '마루', 5);
INSERT INTO device VALUES (1, 'N-01', 'laptop', 2), (2, 'N-02', 'laptop', 3), (3, 'T-01', 'tablet', 4), (4, 'P-01', 'printer', 5), (5, 'N-03', 'laptop', NULL);

-- axioth가 붙는 역할: 읽기만 할 수 있다.
CREATE ROLE reader LOGIN PASSWORD 'sample-only';
GRANT SELECT ON ALL TABLES IN SCHEMA public TO reader;
