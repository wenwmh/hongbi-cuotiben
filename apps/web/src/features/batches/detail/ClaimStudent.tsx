import { StudentEntityPicker, type StudentEntityPickerProps } from './StudentEntityPicker';

export { StudentEntityPicker, type StudentEntityPickerProps };

export function ClaimStudent(props: StudentEntityPickerProps) {
  return <StudentEntityPicker {...props} />;
}
