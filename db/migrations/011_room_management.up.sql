ALTER TABLE facility.room
  ADD COLUMN attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD CONSTRAINT room_attributes_object_check CHECK (jsonb_typeof(attributes) = 'object');
