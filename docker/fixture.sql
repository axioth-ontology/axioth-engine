-- Run only in an empty disposable database named fixture.
CREATE TABLE places (id INT PRIMARY KEY, label VARCHAR(40));
CREATE TABLE orders (
  id INT PRIMARY KEY,
  place_id INT,
  amount DECIMAL(18,4),
  private_note VARCHAR(40),
  FOREIGN KEY (place_id) REFERENCES places(id)
);
INSERT INTO places VALUES (1,'north');
INSERT INTO orders VALUES (1,1,12.3400,'omit');
