import math
import random
import chess
import chess.engine

engine = chess.engine.SimpleEngine.popen_uci(
    "/usr/games/stockfish"
)

def centipawn_to_acc(cp):
    return 1 / (1 + math.exp(-0.00368208 * cp))

def feature_select(board, move_san, infos):
    """
    Extracts chess move features using Stockfish engine analysis and
    board-state information.

    Parameters:
        board (chess.Board):
            The current chess position before the move is played.

        move_san (str):
            The move being evaluated, expressed in Standard Algebraic
            Notation (SAN).

        depth (int, optional):
            Stockfish search depth used to evaluate the position.
            Defaults to 15.

    Returns:
        dict: A dictionary containing the following features:

            acc (float):
                Accuracy loss of the played move compared to the
                engine's best move. Lower values indicate better moves.

            piece (int):
                Piece type of the moved piece, using python-chess
                piece type constants.

            capture (bool):
                Whether the move captures an opponent's piece.

            check (bool):
                Whether the move gives check.

            aggressiveness (float):
                A normalized score for captures, checks, forward advances
                into enemy territory, and rooks moving onto open or
                semi-open files.

            move_left (bool) and move_right (bool):
                Whether the move changes files toward the human viewer's
                left or right, assuming the viewer is opposite the side
                to move.

            king_pressure (int):
                Change in the number of attacks by the moving side
                on squares in the opponent king's surrounding zone.

            opp_replies (int):
                Number of legal moves available to the opponent
                after the played move.

            forcedness (float):
                This move's win-chance evaluation minus the strongest
                alternative. Positive values indicate a uniquely better
                move; negative values mean another move evaluates better.

            sacrifice (bool):
                Whether the move appears to sacrifice a valuable
                piece for less immediate material.

            brilliant (bool):
                Whether the move satisfies the heuristic criteria
                for a brilliant sacrifice, based on material loss,
                resulting win probability, and alternative moves.

            phase (float):
                Phase based on the side with less non-pawn material,
                ranging from 0 (opening) to 1 (endgame).

    Notes:
        - Engine evaluations are converted using centipawn_to_acc().
        - Mate scores are represented using a value of 10000.
        - The function analyzes all legal moves to compare the
          played move against the engine's alternatives.
    """

    move = board.parse_san(move_san)
    best_eval = infos[0]['score'].pov(board.turn).score(mate_score=10000)

    info = next(i for i in infos if i["pv"][0] == move)
    move_eval = info['score'].pov(board.turn).score(mate_score=10000)

    features = {}
    features['acc'] = max(0, centipawn_to_acc(best_eval) - centipawn_to_acc(move_eval))
    features['piece'] = board.piece_type_at(move.from_square)
    features['capture'] = board.is_capture(move)
    features['check'] = board.gives_check(move)

    us = board.turn
    after = board.copy()
    after.push(move)
    from_rank = chess.square_rank(move.from_square)
    to_rank = chess.square_rank(move.to_square)
    advances = to_rank > from_rank if us == chess.WHITE else to_rank < from_rank
    in_enemy_half = to_rank >= 4 if us == chess.WHITE else to_rank <= 3
    rook_file_score = 0.0
    if board.piece_type_at(move.from_square) == chess.ROOK:
        target_file = chess.square_file(move.to_square)
        pawns_on_file = [
            piece for square, piece in after.piece_map().items()
            if piece.piece_type == chess.PAWN and chess.square_file(square) == target_file
        ]
        if not any(piece.color == us for piece in pawns_on_file):
            rook_file_score = 0.5 if any(piece.color != us for piece in pawns_on_file) else 1.0
    file_delta = chess.square_file(move.to_square) - chess.square_file(move.from_square)
    viewer_is_black = not us
    view_file_delta = -file_delta if viewer_is_black else file_delta
    features["move_left"] = view_file_delta < 0
    features["move_right"] = view_file_delta > 0
    features["aggressiveness"] = (
        float(features["capture"]) +
        float(features["check"]) +
        float(advances and in_enemy_half) +
        rook_file_score
    ) / 4
    ek = after.king(not us)
    zone = after.attacks(ek) | chess.SquareSet([ek])
    features['king_pressure'] = sum(len(after.attackers(us, s)) - len(board.attackers(us, s)) for s in zone)
    features['opp_replies'] = after.legal_moves.count()

    win = centipawn_to_acc(move_eval)
    others = [
        centipawn_to_acc(i["score"].pov(us).score(mate_score=10000))
        for i in infos if i["pv"][0] != move
    ]
    features["forcedness"] = win - max(others) if others else 1.0
    is_best = win >= max(others, default=win)

    v = {1: 1, 2: 3, 3: 3, 4: 5, 5: 9, 6: 100}
    piece = v[board.piece_type_at(move.from_square)]
    gained = 1 if board.is_en_passant(move) else v.get(board.piece_type_at(move.to_square), 0)

    recaptures = [m for m in after.legal_moves if m.to_square == move.to_square and after.is_capture(m)]
    cheapest = min((v[after.piece_type_at(m.from_square)] for m in recaptures), default=None)
    hanging = cheapest is not None and (cheapest < piece or not after.is_attacked_by(us, move.to_square))
    sacrifice = piece >= 3 and gained < piece and hanging

    features["sacrifice"] = sacrifice
    features["brilliant"] = bool(
        sacrifice and is_best and win >= 0.55 and features["forcedness"] >= 0.03
    )

    val = {chess.KNIGHT: 3, chess.BISHOP: 3, chess.ROOK: 5, chess.QUEEN: 9}
    material_by_side = {chess.WHITE: 0, chess.BLACK: 0}
    for piece in board.piece_map().values():
        material_by_side[piece.color] += val.get(piece.piece_type, 0)
    features['phase'] = 1 - (min(material_by_side.values()) / 31)
    features['phase'] = max(0, min(1, features['phase']))

    return features

def score_move(weights, board, move_san, infos):
    """
    Generate a customizable chess move evaluation configuration.

    Return a dictionary with exactly two top-level keys:

        {
            "start": {...},
            "end": {...}
        }

    Each contains a dictionary of feature weights for evaluating chess
    moves. The "start" weights apply at phase 0 (opening), while the
    "end" weights apply at phase 1 (endgame).

    Weights are linearly interpolated based on the current game phase:

        weight = start_weight + phase * (end_weight - start_weight)

    Phase is a float between 0 and 1, where:
        0.0 = opening
        1.0 = endgame

    Both dictionaries must contain the same keys.

    Available weights:

    1. accuracy (float):
        Controls how strongly engine accuracy affects move selection.
        Higher values favor moves with better engine evaluations.

    2. accuracy_variation (float):
        Controls random noise added to move accuracy evaluations.
        Used to make the engine weaker or less predictable.
        Higher values produce more variation.

    3. desired_accuracy (float):
        Controls the engine's preferred accuracy level.
        Values encourage moves with accuracy closer to the
        specified target.

        Accuracy is reduced below the target, and the excess above it is
        discounted slightly:

            target - 5 * (target - move_accuracy), below target
            move_accuracy - 0.2 * (move_accuracy - target), at/above target

        Random variation is added after this transformation, and adjusted
        accuracy may be negative for very inaccurate moves.

    4. forcedness (float):
        Controls the importance of a move's evaluation margin over
        its strongest alternative. Positive values favor moves that
        are clearly better than the alternatives; negative values
        favor alternatives over a uniquely best move.

    5. piece_pawn (float):
        Controls the importance of moving pawns.

    6. piece_knight (float):
        Controls the importance of moving knights.

    7. piece_bishop (float):
        Controls the importance of moving bishops.

    8. piece_rook (float):
        Controls the importance of moving rooks.

    9. piece_queen (float):
        Controls the importance of moving queens.

    10. piece_king (float):
        Controls the importance of moving kings.

    11. king_pressure (float):
        Controls the importance of moves that increase pressure
        around the opponent's king.

    12. opponent_replies (float):
        Controls the importance of restricting the opponent's
        available legal moves.

    13. sacrifice (float):
        Controls the importance of sacrificing material.
        Higher values encourage moves identified as sacrifices.

    14. brilliant (float):
        Controls the importance of moves classified as brilliant.
        Higher values encourage moves satisfying the brilliant-move
        heuristic.

    15. aggressiveness (float):
        Controls the importance of captures, checks, forward advances
        into enemy territory, and rook moves to open or semi-open files.

    16. move_left and move_right (float):
        Reward horizontal moves toward the human viewer's left or right,
        assuming the viewer is opposite the side to move.

    Weight guidelines:
        - All weights must be numeric.
        - Weights can be positive, zero, or negative.
        - Positive weights encourage a feature.
        - Negative weights discourage a feature.
        - Zero means the feature has no influence.
        - Start and end weights can differ to produce different
          playing styles in different game phases.
        - Both phase dictionaries must use the same feature keys.
        - The forcedness key is optional for older weight dictionaries;
          if omitted, it contributes zero to the move score.
        - Aggressiveness and horizontal-direction keys are optional for
          older weight dictionaries and contribute zero when omitted.

    Return:
        dict: A dictionary containing "start" and "end" weight
              dictionaries with identical feature keys.
    """

    features = feature_select(board, move_san, infos)

    p = features["phase"]
    w = {k: weights["start"][k] + p * (weights["end"][k] - weights["start"][k]) for k in weights["start"]}

    base_accuracy = max(0.0, min(1.0, 1 - features["acc"]))
    target_accuracy = w["desired_accuracy"]
    adjusted_accuracy = (
        target_accuracy - 5 * (target_accuracy - base_accuracy)
        if base_accuracy < target_accuracy
        else base_accuracy - 0.2 * (base_accuracy - target_accuracy)
    )
    accuracy = min(
        1.0,
        adjusted_accuracy + random.gauss(0, abs(w["accuracy_variation"]))
    )

    score = w["accuracy"] * accuracy
    score += w.get("forcedness", 0.0) * features["forcedness"]
    score += w[f"piece_{chess.piece_name(features['piece'])}"]
    score += w.get("aggressiveness", 0.0) * features["aggressiveness"]
    score += w.get("move_left", 0.0) * features["move_left"]
    score += w.get("move_right", 0.0) * features["move_right"]
    score += w["king_pressure"] * features["king_pressure"] / 10
    score += w["opponent_replies"] * (1 - min(features["opp_replies"], 30) / 30)
    score += w["sacrifice"] * features["sacrifice"]
    score += w["brilliant"] * features["brilliant"]

    return score

def best_move(weights, board, depth=10):
    if board.is_game_over():
        return None
    infos = engine.analyse(board, chess.engine.Limit(depth=depth), multipv=board.legal_moves.count())
    return max(board.legal_moves, key=lambda m: score_move(weights, board, board.san(m), infos))