import Mathlib
import Cslib

namespace LemmaEnvironment

theorem real_square (x y : ℝ) : (x + y) ^ 2 = x ^ 2 + 2 * x * y + y ^ 2 := by
  ring

theorem sequence_head (a : Nat) (s : Cslib.ωSequence Nat) :
    Cslib.ωSequence.head (Cslib.ωSequence.cons a s) = a :=
  Cslib.ωSequence.head_cons a s

end LemmaEnvironment
