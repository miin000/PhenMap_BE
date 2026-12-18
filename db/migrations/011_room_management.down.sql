ALTER TABLE facility.room
  DROP CONSTRAINT IF EXISTS room_attributes_object_check,
  DROP COLUMN IF EXISTS attributes;
